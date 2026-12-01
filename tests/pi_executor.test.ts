import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { ExecutorCall } from "../integrations/pi/executor-client.ts";
import {
  callCommentry,
  type CheckoutScope,
} from "../integrations/pi/executor.ts";

test("the Pi tool routes unversioned operations through the shared client without crossing worktree boundaries", async () => {
  const calls: { tool: string; input: Record<string, unknown> }[] = [];
  const threads: Record<
    string,
    { id: string; project_id: string; worktree_id: string | null }
  > = {
    current: { id: "current", project_id: "proj-1", worktree_id: "wt-1" },
    sibling: { id: "sibling", project_id: "proj-1", worktree_id: "wt-2" },
    other: { id: "other", project_id: "proj-2", worktree_id: "wt-other" },
    bound: {
      id: "bound",
      project_id: "proj-override",
      worktree_id: "wt-override",
    },
    projectWide: {
      id: "projectWide",
      project_id: "proj-override",
      worktree_id: "wt-other",
    },
  };
  const call: ExecutorCall = async <T>(
    tool: string,
    input: Record<string, unknown>,
  ) => {
    calls.push({ tool, input });
    assert.ok(
      tool.startsWith("inbox.") ||
        tool.startsWith("threads.") ||
        tool.startsWith("deliveries."),
      `unexpected tool ${tool}`,
    );
    if (tool === "inbox.sync") {
      assert.equal(
        input.thread_id,
        undefined,
        "inbox.sync must not prefetch full thread payloads for scope checks",
      );
      return {
        unchanged: false,
        cursor: 10,
        project: { id: "proj-1" },
        worktree: { id: "wt-1" },
        threads: [],
        next: null,
      } as T;
    }
    if (tool === "inbox.thread") {
      const target = threads[input.thread_id as string];
      assert.ok(target, `unknown test thread ${String(input.thread_id)}`);
      return {
        thread: target,
        messages: [],
        captures: [],
        snapshot: input.snapshot ?? 42,
      } as T;
    }
    return { ok: true, tool } as T;
  };

  const checkout = { repo_key: "r", worktree_key: "w", name: "repo" };
  const scope: CheckoutScope = {
    project: "/repo",
    directory: "/state",
    checkout,
  };

  const listed = await callCommentry(call, scope, "list", { limit: 20 });
  assert.deepEqual(listed, {
    unchanged: false,
    cursor: 10,
    project: { id: "proj-1" },
    worktree: { id: "wt-1" },
    threads: [],
    next: null,
  });
  assert.deepEqual(calls[0], {
    tool: "inbox.sync",
    input: {
      repo_key: "r",
      worktree_key: "w",
      after: undefined,
      after_id: undefined,
      limit: 20,
      include_resolved: undefined,
    },
  });

  await assert.rejects(
    callCommentry(call, scope, "reply", {
      thread_id: "other",
      body: "No",
      key: "other",
    }),
    /another project or worktree/,
  );

  await assert.rejects(
    callCommentry(call, scope, "read", {
      thread_id: "sibling",
    }),
    /another project or worktree/,
  );

  await assert.rejects(
    callCommentry(call, scope, "reply", {
      thread_id: "current",
      body: "No key",
    }),
    /durable key/,
  );

  // Without known project_id/worktree_id, read uses one lightweight inbox.sync (no thread_id)
  // plus one inbox.thread and returns that result directly.
  const callsBeforeUnresolvedRead = calls.length;
  const unresolvedRead = await callCommentry(call, scope, "read", {
    thread_id: "current",
    snapshot: 35,
  });
  assert.deepEqual(calls.slice(callsBeforeUnresolvedRead), [
    {
      tool: "inbox.sync",
      input: { repo_key: "r", worktree_key: "w", limit: 1 },
    },
    {
      tool: "inbox.thread",
      input: { thread_id: "current", snapshot: 35 },
    },
  ]);
  assert.deepEqual(unresolvedRead, {
    thread: threads.current,
    messages: [],
    captures: [],
    snapshot: 35,
  });

  // When project_id/worktree_id are already known on the scope, read makes only 1 inbox.thread call.
  const knownScope: CheckoutScope = {
    ...scope,
    project_id: "proj-1",
    worktree_id: "wt-1",
  };
  const callsBeforeKnownRead = calls.length;
  const knownRead = await callCommentry(call, knownScope, "read", {
    thread_id: "current",
  });
  assert.deepEqual(calls.slice(callsBeforeKnownRead), [
    {
      tool: "inbox.thread",
      input: { thread_id: "current" },
    },
  ]);
  assert.deepEqual(knownRead, {
    thread: threads.current,
    messages: [],
    captures: [],
    snapshot: 42,
  });

  await callCommentry(call, knownScope, "reply", {
    thread_id: "current",
    body: "An answer",
    key: "reply-1",
  });
  assert.deepEqual(calls.at(-1), {
    tool: "threads.reply",
    input: {
      thread_id: "current",
      key: "reply-1",
      agent_runtime: "pi",
      body: "An answer",
      reply_to_id: undefined,
      captures: undefined,
    },
  });

  await callCommentry(call, knownScope, "resolve", {
    thread_id: "current",
    resolved: true,
    key: "resolve-1",
  });
  assert.deepEqual(calls.at(-1), {
    tool: "threads.resolve",
    input: { thread_id: "current", key: "resolve-1", resolved: true },
  });

  await callCommentry(call, knownScope, "read_state", {
    thread_id: "current",
    seen_seq: 12,
    key: "seen-1",
  });
  assert.deepEqual(calls.at(-1), {
    tool: "threads.read_state",
    input: {
      thread_id: "current",
      key: "seen-1",
      seen_seq: 12,
      unread: undefined,
    },
  });

  // Caller cannot escape checkout scope via project_id in input.
  await callCommentry(call, scope, "create", {
    title: "Title",
    body: "First",
    key: "create-1",
    project_id: "wrong",
  });
  assert.deepEqual(calls.at(-1), {
    tool: "threads.create",
    input: {
      checkout,
      key: "create-1",
      agent_runtime: "pi",
      title: "Title",
      body: "First",
      origin_thread_id: undefined,
      captures: undefined,
    },
  });

  // Batch create via items passes agent_runtime: "pi" and scopes each item.
  await callCommentry(call, scope, "create", {
    key: "batch-1",
    items: [
      { item_key: "topic", title: "Finding", body: "First", project_id: "bad" },
    ],
  });
  assert.deepEqual(calls.at(-1), {
    tool: "threads.create",
    input: {
      key: "batch-1",
      agent_runtime: "pi",
      items: [
        {
          item_key: "topic",
          title: "Finding",
          body: "First",
          origin_thread_id: undefined,
          captures: undefined,
          checkout,
        },
      ],
    },
  });

  // Explicit override scopes to project_id / worktree_id without calling inbox.sync.
  const overridden: CheckoutScope = {
    ...scope,
    override: { project_id: "proj-override", worktree_id: "wt-override" },
  };
  const callsBeforeOverrideRead = calls.length;
  await callCommentry(call, overridden, "read", { thread_id: "bound" });
  assert.deepEqual(calls.slice(callsBeforeOverrideRead), [
    { tool: "inbox.thread", input: { thread_id: "bound" } },
  ]);
  await assert.rejects(
    callCommentry(call, overridden, "read", { thread_id: "projectWide" }),
    /another project or worktree/,
  );

  // Project-wide override permits any worktree in that project, still with 1 inbox.thread call.
  const projectOnlyOverride: CheckoutScope = {
    ...scope,
    override: { project_id: "proj-override" },
  };
  const callsBeforeProjectRead = calls.length;
  await callCommentry(call, projectOnlyOverride, "read", {
    thread_id: "projectWide",
  });
  assert.deepEqual(calls.slice(callsBeforeProjectRead), [
    { tool: "inbox.thread", input: { thread_id: "projectWide" } },
  ]);
  await assert.rejects(
    callCommentry(call, projectOnlyOverride, "read", { thread_id: "current" }),
    /another project or worktree/,
  );

  await callCommentry(call, overridden, "create", {
    title: "Bound",
    body: "Body",
    key: "create-override",
  });
  assert.deepEqual(calls.at(-1), {
    tool: "threads.create",
    input: {
      project_id: "proj-override",
      worktree_id: "wt-override",
      key: "create-override",
      agent_runtime: "pi",
      title: "Bound",
      body: "Body",
      origin_thread_id: undefined,
      captures: undefined,
    },
  });
});

test("registered commentry tool accepts a fresh ExtensionContext for the same session ID and rejects a different session ID", async (t) => {
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "typebox") {
        return { url: "commentry-test://typebox", shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "commentry-test://typebox") {
        return {
          format: "module",
          shortCircuit: true,
          source: `export const Type = {
            Object: (properties) => ({ type: "object", properties }),
            Union: (schemas) => ({ type: "union", schemas }),
            Literal: (value) => ({ type: "literal", value }),
            Record: (key, value) => ({ type: "record", key, value }),
            String: () => ({ type: "string" }),
            Unknown: () => ({ type: "unknown" }),
          };`,
        };
      }
      return nextLoad(url, context);
    },
  });

  const dir = await mkdtemp(join(tmpdir(), "commentry-pi-index-"));
  const command = join(dir, "commentry");
  const delayFlag = join(dir, "delay-scope");
  const executorLog = join(dir, "executor-calls.jsonl");
  const fakeCli = `#!/usr/bin/env node
const { appendFileSync, existsSync } = require("node:fs");
const { createInterface } = require("node:readline");
const args = process.argv.slice(2);
if (args[0] === "scope") {
  const finish = () => {
    console.log(JSON.stringify({
      ok: true,
      result: {
        project: ${JSON.stringify(dir)},
        directory: ${JSON.stringify(join(dir, "state"))},
        checkout: { repo_key: "repo-key", worktree_key: "wt-key", name: "repo" },
      },
    }));
  };
  if (existsSync(${JSON.stringify(delayFlag)})) {
    setTimeout(finish, 80);
  } else {
    finish();
  }
  return;
}
if (args[0] === "executor-client") {
  createInterface({ input: process.stdin }).on("line", (line) => {
    const req = JSON.parse(line);
    if (req.method !== "call") return;
    appendFileSync(${JSON.stringify(executorLog)}, JSON.stringify({ tool: req.tool, input: req.input }) + "\\n");
    if (req.tool === "inbox.sync") {
      console.log(JSON.stringify({
        id: req.id,
        result: {
          unchanged: false,
          cursor: 10,
          project: { id: "proj-1" },
          worktree: { id: "wt-1" },
          threads: [],
          next: null,
        },
      }));
      return;
    }
    if (req.tool === "inbox.thread") {
      console.log(JSON.stringify({
        id: req.id,
        result: {
          thread: { id: req.input.thread_id, project_id: "proj-1", worktree_id: "wt-1" },
          messages: [{ id: "m1", body: "Hello" }],
          captures: [],
          snapshot: 10,
        },
      }));
      return;
    }
    console.log(JSON.stringify({ id: req.id, error: "unexpected tool " + req.tool }));
  });
  return;
}
process.exit(1);
`;
  await writeFile(command, fakeCli, { mode: 0o700 });

  const previousEnv = {
    COMMENTRY_EXECUTABLE: process.env.COMMENTRY_EXECUTABLE,
    REX_SESSION: process.env.REX_SESSION,
    REX_BLOCK: process.env.REX_BLOCK,
  };
  process.env.COMMENTRY_EXECUTABLE = command;
  delete process.env.REX_SESSION;
  delete process.env.REX_BLOCK;

  let shutdownHandler: (() => void | Promise<void>) | undefined;
  t.after(async () => {
    await shutdownHandler?.();
    if (previousEnv.COMMENTRY_EXECUTABLE === undefined) {
      delete process.env.COMMENTRY_EXECUTABLE;
    } else {
      process.env.COMMENTRY_EXECUTABLE = previousEnv.COMMENTRY_EXECUTABLE;
    }
    if (previousEnv.REX_SESSION === undefined) {
      delete process.env.REX_SESSION;
    } else {
      process.env.REX_SESSION = previousEnv.REX_SESSION;
    }
    if (previousEnv.REX_BLOCK === undefined) {
      delete process.env.REX_BLOCK;
    } else {
      process.env.REX_BLOCK = previousEnv.REX_BLOCK;
    }
    hooks.deregister();
    await rm(dir, { recursive: true, force: true });
  });

  const { default: commentry } = await import("../integrations/pi/index.ts");

  type RegisteredTool = Parameters<ExtensionAPI["registerTool"]>[0];
  let registeredTool: RegisteredTool | undefined;
  let sessionStartHandler:
    | ((event: unknown, ctx: ExtensionContext) => void | Promise<void>)
    | undefined;
  let activeTools: string[] = [];

  const mockPi: ExtensionAPI = {
    sendUserMessage() {},
    registerTool(definition) {
      registeredTool = definition as RegisteredTool;
    },
    on(event: string, handler: (...args: never[]) => unknown) {
      if (event === "session_start") {
        sessionStartHandler = handler as typeof sessionStartHandler;
      } else if (event === "session_shutdown") {
        shutdownHandler = handler as typeof shutdownHandler;
      }
    },
    getActiveTools() {
      return activeTools;
    },
    setActiveTools(tools) {
      activeTools = tools;
    },
    appendEntry() {},
    registerCommand() {},
  };

  const makeContext = (sessionId: string): ExtensionContext => ({
    cwd: dir,
    hasUI: true,
    mode: "tui",
    sessionManager: {
      getSessionId: () => sessionId,
      getEntries: () => [],
    },
    ui: {
      notify() {},
      setStatus() {},
      confirm: async () => false,
      select: async () => undefined,
      input: async () => undefined,
      onTerminalInput: () => () => {},
      custom: async () => undefined as never,
    },
  });

  commentry(mockPi);
  assert.ok(registeredTool, "commentry tool should be registered");
  assert.ok(sessionStartHandler, "session_start handler should be registered");

  const contextA = makeContext("pi-session-1");
  await sessionStartHandler({}, contextA);
  assert.ok(activeTools.includes("commentry"));

  // Pi 1.7.0 passes a fresh ExtensionContext object for each tool call with the same session ID.
  const contextB = makeContext("pi-session-1");
  assert.notEqual(contextA, contextB);
  const reply = await registeredTool.execute(
    "tool-call-1",
    { action: "read", input: { thread_id: "thread-1" } },
    undefined,
    undefined,
    contextB,
  );
  assert.deepEqual(JSON.parse(reply.content[0]!.text), {
    thread: { id: "thread-1", project_id: "proj-1", worktree_id: "wt-1" },
    messages: [{ id: "m1", body: "Hello" }],
    captures: [],
    snapshot: 10,
  });

  // Verify the tool read only called inbox.thread (1 call after session_start's inbox.sync).
  const { readFile } = await import("node:fs/promises");
  const loggedCalls = (await readFile(executorLog, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { tool: string });
  assert.deepEqual(
    loggedCalls.map((entry) => entry.tool),
    ["inbox.sync", "inbox.thread"],
  );

  // A different session ID is rejected immediately.
  const contextOther = makeContext("pi-session-2");
  await assert.rejects(
    registeredTool.execute(
      "tool-call-2",
      { action: "read", input: { thread_id: "thread-1" } },
      undefined,
      undefined,
      contextOther,
    ),
    /Commentry is not connected for this session/,
  );

  // If the active session changes while checkoutScope is in flight, execute rejects.
  await writeFile(delayFlag, "1");
  const inFlight = registeredTool.execute(
    "tool-call-3",
    { action: "read", input: { thread_id: "thread-1" } },
    undefined,
    undefined,
    makeContext("pi-session-1"),
  );
  await shutdownHandler?.();
  await assert.rejects(inFlight, /The active Pi session changed/);
});
