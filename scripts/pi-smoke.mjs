// Optional offline smoke using an installed Pi host, real native IPC and the
// Executor CLI fixture. A controlled input handler answers without a
// model/provider call. No user's inbox, auth or session files are touched.
import { spawn, execFileSync } from "node:child_process";
import {
  access,
  mkdtemp,
  writeFile,
  chmod,
  rm,
  realpath,
} from "node:fs/promises";
import { constants } from "node:fs";
import { join, resolve } from "node:path";
import { request } from "node:http";
import assert from "node:assert/strict";
import { socketPath } from "../integrations/pi/receiver.ts";
import { formatBatchNotice } from "../integrations/pi/workspace.ts";

const binary = resolve("bin/commentry");
const executor = resolve("tests/fixtures/executor");
await access(executor, constants.X_OK);
const root = await realpath(await mkdtemp("/tmp/commentry-pi-smoke-"));
const stateHome = join(root, "state");
const directory = join(stateHome, "commentry");
const linked = join(root, "linked");
const git = (...args) => execFileSync("git", ["-C", root, ...args]);
const env = {
  ...process.env,
  PI_CODING_AGENT_DIR: join(root, "pi"),
  PI_OFFLINE: "1",
  XDG_STATE_HOME: stateHome,
  COMMENTRY_PI_RUNTIME_DIR: join(root, "sockets"),
  COMMENTRY_INBOX_DIR: directory,
  COMMENTRY_PI_TRANSPORT: "native",
  COMMENTRY_TEST_EXECUTOR: "1",
  COMMENTRY_FIXTURE_DB: "",
  COMMENTRY_EXECUTOR_HOST: "",
  EXECUTOR_HOST: "",
  COMMENTRY_EXECUTABLE: binary,
  PATH: [root, resolve("tests/fixtures"), process.env.PATH].join(":"),
  REX_SESSION: "smoke-session",
  REX_BLOCK: "smoke-pane",
};
await writeFile(
  join(root, "rex"),
  `#!/usr/bin/env node\nconst a={id:process.env.SMOKE_TARGET,session:'smoke-session',block:'smoke-pane',harness:'pi',cwd:${JSON.stringify(root)},state:'idle',name:'Smoke Pi'};const action=process.argv[4];console.log(JSON.stringify(action==='agent_list'?{agents:[a]}:a));\n`,
);
await chmod(join(root, "rex"), 0o700);
const availabilityFailure = join(root, "failed-availability");
await writeFile(
  join(root, "executor"),
  `#!/bin/sh
if [ "$1" = mcp ] && [ ! -e ${JSON.stringify(availabilityFailure)} ]; then
  touch ${JSON.stringify(availabilityFailure)}
  echo 'transient fixture availability failure' >&2
  exit 1
fi
exec ${JSON.stringify(executor)} "$@"
`,
  { mode: 0o700 },
);
const helper = join(root, "answer.ts");
await writeFile(
  helper,
  `import { execFileSync } from "node:child_process";
const call = (tool: string, input: unknown) => {
  const raw = execFileSync(${JSON.stringify(executor)}, ["call", "tools.commentry." + tool, "--input-file", "-"], {
    encoding: "utf8",
    input: JSON.stringify(input),
  });
  const reply = JSON.parse(raw);
  if (!reply.execution?.ok || !reply.execution?.value?.ok) {
    throw new Error(JSON.stringify(reply));
  }
  return reply.execution.value.value;
};
export default function (pi: any) {
  pi.on("input", async (event: any, ctx: any) => {
    if (event.source !== "extension" || !event.text.startsWith("COMMENTRY_BATCH\\n")) return;
    const { items } = JSON.parse(event.text.slice(event.text.lastIndexOf("\\n{") + 1));
    if (items.length !== 1) throw new Error("Expected one targeted delivery");
    const { delivery_id, generation } = items[0];
    const picked = call("deliveries.get", { delivery_id });
    if ((picked.delivery.state !== "sent" && picked.delivery.state !== "working") || picked.delivery.generation !== generation) {
      throw new Error("Wrong saved delivery generation");
    }
    call("deliveries.ack", { delivery_id, generation, key: "ack-" + delivery_id + "-" + generation });
    call("deliveries.finish", {
      delivery_id,
      generation,
      harness: "pi",
      key: "finish-" + delivery_id + "-" + generation,
      body: "Native Pi smoke answer " + ctx.sessionManager.getSessionId(),
    });
    ctx.ui.notify("commentry-smoke-finished:" + delivery_id, "info");
    return { action: "handled" };
  });
}
`,
);
let child;
try {
  git("init", "-q");
  git(
    "-c",
    "user.name=Smoke",
    "-c",
    "user.email=smoke@example.invalid",
    "-c",
    "commit.gpgSign=false",
    "commit",
    "--allow-empty",
    "-qm",
    "fixture",
  );
  git("worktree", "add", "--detach", linked);
  child = spawn(
    "pi",
    [
      "--offline",
      "--mode",
      "rpc",
      "--no-session",
      "--no-extensions",
      "--no-mcp",
      "--no-skills",
      "--no-context-files",
      "--no-prompt-templates",
      "-e",
      resolve("integrations/pi/index.ts"),
      "-e",
      helper,
    ],
    {
      cwd: root,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  let output = "",
    stderr = "";
  const records = [];
  const waiters = [];
  child.stdout.on("data", (chunk) => {
    output += chunk;
    let end;
    while ((end = output.indexOf("\n")) >= 0) {
      const line = output.slice(0, end);
      output = output.slice(end + 1);
      if (!line.trim()) continue;
      const record = JSON.parse(line);
      records.push(record);
      for (const wake of [...waiters]) wake();
    }
  });
  child.stderr.on("data", (chunk) => (stderr += chunk));
  function waitFor(predicate) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(
          Error("Pi smoke timed out: " + stderr + JSON.stringify(records)),
        );
      }, 15000);
      const check = () => {
        const found = records.find(predicate);
        if (found) {
          cleanup();
          resolve(found);
        }
      };
      const cleanup = () => {
        clearTimeout(timer);
        const i = waiters.indexOf(check);
        if (i >= 0) waiters.splice(i, 1);
      };
      waiters.push(check);
      check();
    });
  }
  const rpc = async (type) => {
    const id = type + Math.random();
    child.stdin.write(JSON.stringify({ id, type }) + "\n");
    const reply = await waitFor((r) => r.type === "response" && r.id === id);
    assert.equal(reply.success, true, JSON.stringify(reply));
    return reply.data;
  };
  const commands = await rpc("get_commands");
  assert.ok(
    JSON.stringify(commands).includes("threads"),
    "extension /threads command was not registered",
  );
  const target = `smoke-session/smoke-pane/${child.pid}`;
  const path = socketPath(target, env.COMMENTRY_PI_RUNTIME_DIR);
  const status = () =>
    new Promise((resolve, reject) => {
      const req = request({ socketPath: path, path: "/status" }, (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve(JSON.parse(text)));
      });
      req.on("error", reject);
      req.end();
    });
  await waitFor(
    (r) =>
      r.type === "extension_ui_request" &&
      r.method === "notify" &&
      r.notifyType === "warning" &&
      typeof r.message === "string" &&
      r.message.startsWith("Commentry: "),
  );
  await access(availabilityFailure, constants.F_OK);
  const before = await status();
  const cli = (args) =>
    JSON.parse(
      execFileSync(binary, ["--directory", directory, ...args], {
        cwd: root,
        env: { ...env, SMOKE_TARGET: target },
        encoding: "utf8",
      }),
    );
  function inbox(route, input) {
    const reply = JSON.parse(
      execFileSync(
        executor,
        ["call", "tools.commentry." + route, "--input-file", "-"],
        {
          encoding: "utf8",
          env,
          input: JSON.stringify(input),
        },
      ),
    );
    assert.equal(reply.execution.value.ok, true, JSON.stringify(reply));
    return reply.execution.value.value;
  }
  const local = cli(["scope", "--project", root]);
  assert.ok(local.ok, JSON.stringify(local));
  const { checkout } = local.result;
  const first = inbox("threads.create", {
    checkout,
    title: "Main",
    key: "main",
    body: "Native transport smoke question",
  });
  const worktree = cli(["scope", "--project", linked]);
  assert.ok(worktree.ok, JSON.stringify(worktree));
  const other = inbox("threads.create", {
    checkout: worktree.result.checkout,
    title: "Linked",
    key: "linked",
    body: "Keep pending",
  });
  assert.equal(other.project_id, first.project_id);
  assert.notEqual(other.worktree_id, first.worktree_id);
  const { project_id, worktree_id } = first;
  assert.deepEqual(
    inbox("inbox.sync", { project_id, worktree_id }).threads.map((t) => t.id),
    [first.thread.id],
  );
  const selected = cli(["agent", "--project", root, "select", target]);
  assert.equal(selected.ok, true, JSON.stringify(selected));
  let step = 0;
  const send = async (session) => {
    step += 1;
    const sent = inbox("deliveries.send", {
      key: `send-${step}`,
      project_id,
      worktree_id,
      thread_id: first.thread.id,
      mode: "queue",
      target_session: session,
    });
    assert.equal(sent.items.length, 1, JSON.stringify(sent));
    const item = sent.items[0];
    const notice = formatBatchNotice([
      {
        thread_id: item.thread_id,
        delivery_id: item.delivery_id,
        generation: item.generation,
      },
    ]);
    const delivered = cli([
      "agent",
      "--project",
      root,
      "deliver",
      "--mode",
      "queue",
      "--session",
      session,
      "--text",
      notice,
    ]);
    assert.equal(delivered.ok, true, JSON.stringify(delivered));
    assert.equal(delivered.result.submitted, true, JSON.stringify(delivered));
    await waitFor(
      (r) =>
        r.type === "extension_ui_request" &&
        r.message === "commentry-smoke-finished:" + item.delivery_id,
    );
    assert.equal(
      inbox("deliveries.get", { delivery_id: item.delivery_id }).delivery.state,
      "completed",
    );
    assert.equal(
      inbox("inbox.thread", { thread_id: first.thread.id }).messages.at(-1)
        .body,
      "Native Pi smoke answer " + session,
    );
  };
  await send(before.session);
  await rpc("new_session");
  const after = await status();
  assert.notEqual(
    before.session,
    after.session,
    "session switch retained the old native identity",
  );
  inbox("threads.reply", {
    thread_id: first.thread.id,
    key: "followup",
    body: "Follow up after /new",
  });
  await send(after.session);
  assert.equal(
    inbox("inbox.thread", { thread_id: other.thread.id }).thread.delivery,
    null,
  );
  child.stdin.end();
  const exit = await new Promise((resolve) => child.once("exit", resolve));
  assert.equal(exit, 0, stderr);
  console.log(
    "PASS: installed Pi mounted its receiver despite a transient availability failure, answered COMMENTRY_BATCH work before and after /new, and kept linked worktree threads separate.",
  );
} finally {
  if (child?.exitCode === null) {
    child.kill("SIGTERM");
    await new Promise((resolve) => child.once("exit", resolve));
  }
  await rm(root, { recursive: true, force: true });
}
