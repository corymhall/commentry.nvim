import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { callCommentry } from "../integrations/pi/executor.ts";

test("the Pi tool uses v2 without crossing worktree boundaries", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "commentry-pi-tools-"));
  const path = process.env.PATH;
  process.env.PATH = directory + delimiter + path;
  t.after(async () => {
    process.env.PATH = path;
    await rm(directory, { recursive: true, force: true });
  });
  await writeFile(
    join(directory, "executor"),
    `#!/usr/bin/env node
const fs = require('node:fs');
const [, , command, path, flag, source] = process.argv;
if (command !== 'call' || flag !== '--input-file' || source !== '-') process.exit(1);
const input = JSON.parse(fs.readFileSync(0, 'utf8'));
const action = path.replace('tools.commentry.', '');
if (!action.startsWith('v2.')) process.exit(1);
fs.appendFileSync('calls', JSON.stringify({ action, input }) + '\\n');
const thread = { id: input.thread_id, project_id: 'repo', worktree_id: input.thread_id === 'other' ? 'b' : 'a', last_change: 42 };
const value = action === 'v2.threads.list' ? { items: [] } : action === 'v2.threads.get' ? { thread } : { id: 'saved' };
console.log(JSON.stringify({status:'completed',execution:{ok:true,value:{path,ok:true,value}}}));
`,
    { mode: 0o700 },
  );
  const scope = {
    workspace: "work",
    identity: "user",
    project_id: "repo",
    worktree_id: "a",
  };
  assert.deepEqual(await callCommentry(directory, scope, "list", {}), {
    items: [],
  });
  await assert.rejects(
    callCommentry(directory, scope, "reply", {
      thread_id: "other",
      body: "No",
      key: "other",
    }),
    /another project or worktree/,
  );
  await assert.rejects(
    callCommentry(directory, scope, "reply", {
      thread_id: "current",
      body: "No key",
    }),
    /durable v2 key/,
  );
  await callCommentry(directory, scope, "read", {
    thread_id: "current",
    snapshot: 35,
    after: 2,
  });
  const reply = { thread_id: "current", body: "An answer", key: "reply" };
  assert.deepEqual(await callCommentry(directory, scope, "reply", reply), {
    id: "saved",
  });
  const checkout = { repository_key: "r", worktree_key: "w", name: "repo" };
  await callCommentry(directory, { ...scope, checkout }, "create", {
    title: "Title",
    body: "First",
    key: "create",
    project_id: "wrong",
  });
  await callCommentry(directory, { ...scope, checkout }, "publish", {
    key: "publish",
    items: [
      { item_key: "topic", title: "Finding", message: { body: "First" } },
    ],
  });
  const calls = (await readFile(join(directory, "calls"), "utf8"))
    .trim()
    .split("\n")
    .map((entry) => JSON.parse(entry));
  assert.equal(calls[0].input.worktree_id, scope.worktree_id);
  const history = calls.find(
    ({ action }) => action === "v2.messages.list",
  ).input;
  assert.equal(history.snapshot, 35);
  assert.equal(history.after, 2);
  assert.deepEqual(
    calls
      .filter(({ action }) => action === "v2.messages.post")
      .map(({ input }) => input),
    [{ ...reply, workspace: "work", identity: "user", agent_runtime: "pi" }],
  );
  assert.deepEqual(
    calls.find(({ action }) => action === "v2.threads.create"),
    {
      action: "v2.threads.create",
      input: {
        checkout,
        title: "Title",
        message: { body: "First" },
        key: "create",
        workspace: "work",
        identity: "user",
        agent_runtime: "pi",
      },
    },
  );
  assert.equal(
    calls.find(({ action }) => action === "v2.threads.publish")?.input
      .agent_runtime,
    "pi",
  );
});
