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
const revisionFailure = join(root, "failed-revision");
await writeFile(
  join(root, "executor"),
  `#!/bin/sh
if [ "$1:$2" = call:tools.commentry.revision ] && [ ! -e ${JSON.stringify(revisionFailure)} ]; then
  touch ${JSON.stringify(revisionFailure)}
  echo 'transient fixture revision failure' >&2
  exit 1
fi
exec ${JSON.stringify(executor)} "$@"
`,
  { mode: 0o700 },
);
const helper = join(root, "answer.ts");
await writeFile(
  helper,
  `import {callCommentry} from ${JSON.stringify(resolve("integrations/pi/executor.ts"))};
export default function(pi){pi.on('input',async(event,ctx)=>{
 if(event.source!=='extension'||!event.text.startsWith('COMMENTRY_BATCH_V1'))return;
 const {items, project}=JSON.parse(event.text.slice(event.text.lastIndexOf('\\n{')+1));
 if(items.length!==1)throw new Error('Expected one targeted delivery');
 const {thread,claim_ids}=items[0];
 await callCommentry(ctx.cwd, project, ctx.sessionManager.getSessionId(), 'finish', {
   thread, claim_ids, request_id:'pi-smoke-answer', body:'Native Pi smoke answer',
 });
 ctx.ui.notify('commentry-smoke-finished','info');return {action:'handled'};
});}
`,
);
let child;
try {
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
      r.message === "Commentry: transient fixture revision failure",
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
  function inbox(input) {
    const reply = JSON.parse(
      execFileSync(
        executor,
        ["call", "tools.commentry.rpc", "--input-file", "-"],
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
  const threadID = inbox({
    action: "create",
    project: root,
    body: "Native transport smoke question",
  });
  const attached = cli(["agent", "--project", root, "attach", target]);
  assert.equal(attached.ok, true, JSON.stringify(attached));
  assert.equal(
    attached.result.delivery_error,
    undefined,
    JSON.stringify(attached),
  );
  assert.equal(attached.result.sent, 0, JSON.stringify(attached));
  const unrelated = inbox({
    action: "create",
    project: root,
    body: "Keep pending",
  });
  inbox({ action: "queue", thread: unrelated });
  const saved = inbox({ action: "queue", thread: threadID });
  assert.equal(saved.status, "pending");
  const dispatched = cli([
    "agent",
    "--project",
    root,
    "dispatch",
    "--thread",
    threadID,
    "--queue-id",
    saved.id,
  ]);
  assert.equal(dispatched.ok, true, JSON.stringify(dispatched));
  assert.equal(dispatched.result.sent, 1, JSON.stringify(dispatched));
  await waitFor(
    (r) =>
      r.type === "extension_ui_request" &&
      r.message === "commentry-smoke-finished",
  );
  const thread = inbox({ action: "read", thread: threadID });
  assert.equal(thread.messages.at(-1).body, "Native Pi smoke answer");
  assert.equal(thread.queue[0].status, "complete");
  assert.equal(thread.resolved, false);
  assert.equal(thread.session_activity.at(-1).session.id, before.session);
  assert.equal(
    inbox({ action: "read", thread: unrelated }).queue[0].status,
    "pending",
  );
  await rpc("new_session");
  const after = await status();
  assert.notEqual(
    before.session,
    after.session,
    "session switch retained the old native identity",
  );
  child.stdin.end();
  const exit = await new Promise((resolve) => child.once("exit", resolve));
  assert.equal(exit, 0, stderr);
  console.log(
    "PASS: installed Pi mounted its receiver despite a transient revision failure, answered targeted saved work, replaced its session identity, and shut down.",
  );
} finally {
  if (child?.exitCode === null) {
    child.kill("SIGTERM");
    await new Promise((resolve) => child.once("exit", resolve));
  }
  await rm(root, { recursive: true, force: true });
}
