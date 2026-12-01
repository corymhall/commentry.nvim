import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutorCall } from "../integrations/pi/executor-client.ts";
import {
  callCommentry,
  type CheckoutScope,
} from "../integrations/pi/executor.ts";

test("the Pi tool routes unversioned operations through the shared client without crossing worktree boundaries", async () => {
  const calls: { tool: string; input: Record<string, unknown> }[] = [];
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
      if (input.thread_id) {
        return (
          input.thread_id === "other"
            ? { unchanged: false, cursor: 42, threads: [], next: null }
            : {
                unchanged: false,
                cursor: 42,
                threads: [],
                next: null,
                thread: {
                  summary: { id: input.thread_id },
                  messages: [],
                  captures: [],
                },
              }
        ) as T;
      }
      return { unchanged: false, cursor: 10, threads: [], next: null } as T;
    }
    if (tool === "inbox.thread") {
      return {
        thread: { id: input.thread_id },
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
    callCommentry(call, scope, "reply", {
      thread_id: "current",
      body: "No key",
    }),
    /durable key/,
  );

  await callCommentry(call, scope, "read", {
    thread_id: "current",
    snapshot: 35,
  });
  assert.deepEqual(calls.at(-1), {
    tool: "inbox.thread",
    input: { thread_id: "current", snapshot: 35 },
  });

  await callCommentry(call, scope, "reply", {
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

  await callCommentry(call, scope, "resolve", {
    thread_id: "current",
    resolved: true,
    key: "resolve-1",
  });
  assert.deepEqual(calls.at(-1), {
    tool: "threads.resolve",
    input: { thread_id: "current", key: "resolve-1", resolved: true },
  });

  await callCommentry(call, scope, "read_state", {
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

  // Explicit override scopes to project_id / worktree_id instead of checkout.
  const overridden: CheckoutScope = {
    ...scope,
    override: { project_id: "proj-override", worktree_id: "wt-override" },
  };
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
