import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { callCommentry } from "../integrations/pi/executor.ts";

test("Pi uses a named inbox across origins and sends attribution on the scoped write", async (t) => {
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
fs.appendFileSync('calls', JSON.stringify({ action, input }) + '\\n');
const shared = { id: 'shared', inbox: 'ideas', project: '/another', title: 'Idea', messages: [{ body: 'Private history' }], unread: true, resolved: false, extra: 'Retained on read' };
const value = action === 'list' ? [shared] : action === 'read' ? shared : { id: 'reply' };
console.log(JSON.stringify({status:'completed',execution:{ok:true,value:{path,ok:true,value}}}));
`,
    { mode: 0o700 },
  );

  const list = await callCommentry(directory, "/current", "pi-1", "list", {
    inbox: "ideas",
  });
  assert.deepEqual(list, [
    {
      id: "shared",
      inbox: "ideas",
      project: "/another",
      title: "Idea",
      unread: true,
      resolved: false,
      message_count: 1,
    },
  ]);
  const reply = { thread: "shared", body: "An answer" };
  await assert.rejects(
    callCommentry(directory, "/current", "pi-1", "reply", reply),
    /another project or inbox/,
  );
  await assert.rejects(
    callCommentry(directory, "/current", "pi-1", "finish", {
      ...reply,
      inbox: "ideas",
    }),
    /do not support agent delivery/,
  );
  assert.deepEqual(
    await callCommentry(directory, "/current", "pi-1", "reply", {
      ...reply,
      inbox: "ideas",
    }),
    { id: "reply" },
  );
  const calls = (await readFile(join(directory, "calls"), "utf8"))
    .trim()
    .split("\n")
    .map((entry) => JSON.parse(entry));
  assert.deepEqual(calls, [
    { action: "list", input: { inbox: "ideas" } },
    { action: "read", input: { thread: "shared" } },
    { action: "read", input: { thread: "shared" } },
    {
      action: "reply",
      input: { ...reply, author: "pi", session: { harness: "pi", id: "pi-1" } },
    },
  ]);
});
