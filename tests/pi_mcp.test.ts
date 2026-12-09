import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import {
  ExecutorClient,
  type ExecutorPrompt,
} from "../integrations/pi/executor-client.ts";

const server = String.raw`#!/usr/bin/env node
const assert = require('node:assert/strict');
const { appendFileSync } = require('node:fs');
const { createInterface } = require('node:readline');
const expected = process.env.EXPECTED_HOST ? ['mcp', '--host', process.env.EXPECTED_HOST] : ['mcp'];
assert.deepEqual(process.argv.slice(2), expected);
const send = packet => console.log(JSON.stringify({jsonrpc:'2.0', ...packet}));
const answer = (id, path, value) => send({id, result:{content:[],structuredContent:{
  status:'completed', execution:{ok:true, value:{path, ok:true, value}}
}}});
let ready = false;
let held;
let paused;
let native;
let waitingForHold;
let waitingForCancel;
createInterface({input:process.stdin}).on('line', line => {
  const packet = JSON.parse(line);
  appendFileSync('wire',JSON.stringify({pid:process.pid,...packet})+'\n');
  const {id, method, params} = packet;
  if (method === 'initialize') {
    send({id, result:{protocolVersion:params.protocolVersion, capabilities:{tools:{}}, serverInfo:{name:'fixture',version:'1'}}});
    return;
  }
  if (method === 'notifications/initialized') { ready = true; return; }
  assert.ok(ready);
  if (method === 'notifications/cancelled') {
    if (params.requestId === held?.id) {
      answer(held.id, held.path, 'too late');
      held = undefined;
      waitingForCancel?.();
    }
    return;
  }
  if (id === 'form') {
    assert.ok(native);
    answer(native.id, native.path, packet.result);
    return;
  }
  assert.equal(method, 'tools/call');
  if (params.name === 'resume') {
    assert.ok(paused);
    assert.equal(params.arguments.requestId, 'pending-1');
    answer(id, paused.path, params.arguments.response ?? 'browser continuation');
    return;
  }
  assert.equal(params.name, 'call');
  const { path, input } = params.arguments.calls;
  if (input.drop) process.exit(1);
  if (input.hold) {
    held = {id,path};
    waitingForHold?.();
    return;
  }
  if (input.workspace === 'scope' && !held) {
    waitingForHold = () => answer(id,path,{pid:process.pid,input});
    return;
  }
  if (input.project_id === 'project' && held) {
    waitingForCancel = () => answer(id,path,{pid:process.pid,input});
    return;
  }
  if (input.native) {
    native = {id,path};
    send({id:'form', method:'elicitation/create', params:{message:'Supply a value', requestedSchema:{type:'object',properties:{label:{type:'string'}}}}});
    return;
  }
  if (input.pause) {
    paused = {path};
    const browser = input.pause === 'browser' ? {approvalUrl:'https://executor.invalid/approve'} : {};
    send({id,result:{content:[],structuredContent:{status:'approval-required',requestId:'pending-1',elicitation:{message:'Approve this call?'},...browser}}});
    return;
  }
  answer(id,path,{pid:process.pid,input});
});
`;

type Observed = { pid: number; input: Record<string, unknown> };

async function fixture(
  t: TestContext,
  ask?: ConstructorParameters<typeof ExecutorClient>[1],
  options?: { expectedHost?: string; envHost?: string },
) {
  const dir = await mkdtemp(join(tmpdir(), "commentry-mcp-"));
  const stateDir = join(dir, "state");
  await mkdir(stateDir, { recursive: true });
  const command = join(dir, "commentry");
  await writeFile(join(dir, "executor"), server, { mode: 0o700 });
  const quote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'";
  const envHostLine = options?.envHost
    ? `export COMMENTRY_EXECUTOR_HOST=${quote(options.envHost)}`
    : "unset COMMENTRY_EXECUTOR_HOST";
  const expectedHostLine = options?.expectedHost
    ? `export EXPECTED_HOST=${quote(options.expectedHost)}`
    : "unset EXPECTED_HOST";
  await writeFile(
    command,
    `#!/bin/sh\nexport PATH=${quote(dir)}:"$PATH"\nexport COMMENTRY_INBOX_DIR=${quote(stateDir)}\n${envHostLine}\n${expectedHostLine}\nexec ${quote(resolve("bin/commentry"))} "$@"\n`,
    { mode: 0o700 },
  );
  const client = new ExecutorClient(
    dir,
    ask ?? (() => assert.fail("Unexpected prompt")),
    command,
  );
  t.after(async () => {
    await client.close();
    await rm(dir, { recursive: true, force: true });
  });
  const wire = async () =>
    (await readFile(join(dir, "wire"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  return { client, stateDir, wire };
}

test("keeps one bridge across overlapping reads and cancels only the aborted read", async (t) => {
  const { client, wire } = await fixture(t);
  const stop = new AbortController();
  const pending = assert.rejects(
    client.call("inbox.sync", { hold: true }, stop.signal),
    /View closed/,
  );
  const live = await client.call<Observed>("inbox.thread", {
    workspace: "scope",
  });
  stop.abort(new Error("View closed"));
  await pending;
  const later = await client.call<Observed>("inbox.sync", {
    project_id: "project",
  });
  assert.deepEqual(live.input, { workspace: "scope" });
  assert.deepEqual(later.input, { project_id: "project" });
  assert.equal(live.pid, later.pid);
  const packets = await wire();
  assert.equal(packets.filter((p) => p.method === "initialize").length, 1);
  const missing = packets.find((p) => p.params?.arguments?.calls?.input?.hold);
  assert.ok(
    packets.some(
      (p) =>
        p.method === "notifications/cancelled" &&
        p.params.requestId === missing.id,
    ),
  );
  await client.close();
  await assert.rejects(client.call("inbox.sync", {}), /closed/);
});

test("reports an interrupted write without replay and reconnects for a later call", async (t) => {
  const { client, wire } = await fixture(t);
  await assert.rejects(
    client.call("threads.reply", { key: "write", drop: true }),
    /disconnected.*inspect the inbox/,
  );
  const recovered = await client.call<Observed>("inbox.sync", {});
  const packets = await wire();
  const writes = packets.filter(
    (p) => p.params?.arguments?.calls?.path === "tools.commentry.threads.reply",
  );
  assert.equal(writes.length, 1);
  assert.notEqual(writes[0].pid, recovered.pid);
  assert.equal(packets.filter((p) => p.method === "initialize").length, 2);
});

test(
  "dismisses a paused write when its bridge is lost without resuming or replaying it",
  { timeout: 5000 },
  async (t) => {
    let show!: (signal: AbortSignal) => void;
    const prompt = new Promise<AbortSignal>((resolve) => {
      show = resolve;
    });
    const { client, wire } = await fixture(t, async (_request, signal) => {
      show(signal);
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      return { action: "cancel" };
    });
    const pending = assert.rejects(
      client.call("threads.reply", {
        pause: "browser",
        key: "pending-write",
      }),
      /request pending-1 is paused in Executor/,
    );
    const signal = await prompt;
    await assert.rejects(
      client.call("inbox.sync", { drop: true }),
      /disconnected/,
    );
    await pending;
    assert.equal(signal.aborted, true);
    await client.call("inbox.sync", {});
    const calls = (await wire()).filter((p) => p.method === "tools/call");
    assert.deepEqual(
      calls.map((p) => p.params.name),
      ["call", "call", "call"],
    );
    assert.equal(
      calls.filter(
        (p) => p.params.arguments.calls.input.key === "pending-write",
      ).length,
      1,
    );
  },
);

test("resumes the saved approval on the original bridge and handles native input", async (t) => {
  const prompts: ExecutorPrompt[] = [];
  const { client, wire } = await fixture(t, async (prompt) => {
    prompts.push(prompt);
    return prompt.kind === "input"
      ? { action: "accept", content: { label: "provided" } }
      : { action: "accept" };
  });
  assert.deepEqual(await client.call("threads.reply", { pause: "model" }), {
    action: "accept",
  });
  assert.equal(
    await client.call("threads.reply", { pause: "browser" }),
    "browser continuation",
  );
  assert.deepEqual(await client.call("threads.reply", { native: true }), {
    action: "accept",
    content: { label: "provided" },
  });
  assert.equal(prompts[0]?.message, "Approve this call?");
  assert.equal(prompts[1]?.approvalUrl, "https://executor.invalid/approve");
  assert.deepEqual(prompts[2]?.fields, ["label"]);
  const packets = await wire();
  assert.equal(new Set(packets.map((p) => p.pid)).size, 1);
  const calls = packets.filter((p) => p.method === "tools/call");
  assert.deepEqual(
    calls.map((p) => p.params.name),
    ["call", "resume", "call", "resume", "call"],
  );
  assert.deepEqual(calls[3].params.arguments, { requestId: "pending-1" });
});

test("forwards pinned host.json and COMMENTRY_EXECUTOR_HOST through commentry executor-client", async (t) => {
  const pinnedHost = "https://pinned.example.com";
  const pinned = await fixture(t, undefined, { expectedHost: pinnedHost });
  await writeFile(
    join(pinned.stateDir, "host.json"),
    JSON.stringify({ version: 1, host: pinnedHost }),
  );
  const pinnedResult = await pinned.client.call<Observed>("inbox.sync", {
    pinned: true,
  });
  assert.deepEqual(pinnedResult.input, { pinned: true });

  const envHost = "https://env.example.com";
  const envFixture = await fixture(t, undefined, {
    expectedHost: envHost,
    envHost,
  });
  const envResult = await envFixture.client.call<Observed>("inbox.sync", {
    fromEnv: true,
  });
  assert.deepEqual(envResult.input, { fromEnv: true });
});
