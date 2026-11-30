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
import { socketPath } from "../integrations/pi/receiver.ts";
import { request } from "node:http";
import assert from "node:assert/strict";

const binary = resolve("bin/commentry");
const executor = resolve("tests/fixtures/executor");
await access(executor, constants.X_OK);
const root = await realpath(await mkdtemp("/tmp/commentry-pi-smoke-"));
const directory = join(root, "data");
const linked = join(root, "linked");
const git = (...args) => execFileSync("git", ["-C", root, ...args]);
const env = {
  ...process.env,
  PI_CODING_AGENT_DIR: join(root, "pi"),
  PI_OFFLINE: "1",
  COMMENTRY_PI_RUNTIME_DIR: join(root, "sockets"),
  COMMENTRY_INBOX_DIR: directory,
  COMMENTRY_PI_TRANSPORT: "native",
  COMMENTRY_TEST_EXECUTOR: "1",
  COMMENTRY_V2_FIXTURE_DB: "",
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
if [ "$1:$2" = call:tools.commentry.v2.workspaces.list ] && [ ! -e ${JSON.stringify(availabilityFailure)} ]; then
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
  `import {callExecutor} from ${JSON.stringify(resolve("integrations/pi/executor.ts"))};
export default function(pi){pi.on('input',async(event,ctx)=>{
 if(event.source!=='extension'||!event.text.startsWith('COMMENTRY_BATCH_V2'))return;
 const {items,workspace,identity}=JSON.parse(event.text.slice(event.text.lastIndexOf('\\n{')+1));
 if(items.length!==1)throw new Error('Expected one targeted delivery');
 const {request_id,attempt_id}=items[0];
 const scope={workspace,identity,request_id};
 const request=await callExecutor(ctx.cwd,'v2.requests.get',scope);
 if(request.state!=='open'||request.attempt?.id!==attempt_id)throw new Error('Wrong saved attempt');
 await callExecutor(ctx.cwd,'v2.requests.acknowledge',{...scope,attempt_id,key:'ack-'+attempt_id});
 await callExecutor(ctx.cwd,'v2.requests.finish',{...scope,attempt_id,key:'finish-'+attempt_id,body:'Native Pi smoke answer '+ctx.sessionManager.getSessionId()});
 ctx.ui.notify('commentry-smoke-finished:'+request_id,'info');return {action:'handled'};
});}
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
    JSON.stringify(commands).includes("commentry"),
    "extension command was not registered",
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
      r.message === "Commentry: transient fixture availability failure",
  );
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
        ["call", "tools.commentry.v2." + route, "--input-file", "-"],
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
  const local = cli(["scope", "--provision"]);
  assert.ok(local.ok, JSON.stringify(local));
  const { workspace, identity, checkout } = local.result;
  const scope = { workspace, identity };
  const first = inbox("threads.create", {
    ...scope,
    checkout,
    title: "Main",
    key: "main",
    message: { body: "Native transport smoke question" },
  });
  const worktree = cli(["scope", "--project", linked]);
  assert.ok(worktree.ok, JSON.stringify(worktree));
  const other = inbox("threads.create", {
    ...scope,
    checkout: worktree.result.checkout,
    title: "Linked",
    key: "linked",
    message: { body: "Keep pending" },
  });
  assert.equal(other.project_id, first.project_id);
  assert.notEqual(other.worktree_id, first.worktree_id);
  const { project_id, worktree_id } = first;
  assert.deepEqual(
    inbox("threads.list", { ...scope, project_id, worktree_id }).items.map(
      (t) => t.id,
    ),
    [first.id],
  );
  const binding = [
    "--workspace",
    workspace,
    "--project-id",
    project_id,
    "--worktree-id",
    worktree_id,
  ];
  const selected = cli([
    "agent",
    "--project",
    root,
    "workspace-target",
    ...binding,
    "select",
    target,
  ]);
  assert.equal(selected.ok, true, JSON.stringify(selected));
  const send = async (session) => {
    const delivered = cli([
      "agent",
      "--project",
      root,
      "inbox-v2",
      ...binding,
      "--action",
      "send",
      "--thread",
      first.id,
    ]);
    assert.equal(delivered.ok, true, JSON.stringify(delivered));
    assert.equal(delivered.result.sent, 1, JSON.stringify(delivered));
    const { items } = inbox("requests.list", { ...scope, thread_id: first.id });
    const id = items.at(-1).id;
    await waitFor(
      (r) =>
        r.type === "extension_ui_request" &&
        r.message === "commentry-smoke-finished:" + id,
    );
    assert.equal(
      inbox("requests.get", { ...scope, request_id: id }).state,
      "completed",
    );
    assert.equal(
      inbox("messages.list", { ...scope, thread_id: first.id }).items.at(-1)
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
  inbox("messages.post", {
    ...scope,
    thread_id: first.id,
    key: "followup",
    body: "Follow up after /new",
  });
  await send(after.session);
  assert.equal(
    inbox("requests.list", { ...scope, thread_id: other.id }).items.length,
    0,
  );
  child.stdin.end();
  const exit = await new Promise((resolve) => child.once("exit", resolve));
  assert.equal(exit, 0, stderr);
  console.log(
    "PASS: installed Pi mounted its receiver despite a transient availability failure, answered v2 work before and after /new, and kept linked worktree threads separate.",
  );
} finally {
  if (child?.exitCode === null) {
    child.kill("SIGTERM");
    await new Promise((resolve) => child.once("exit", resolve));
  }
  await rm(root, { recursive: true, force: true });
}
