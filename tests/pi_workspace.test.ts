import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { ExecutorCall } from "../integrations/pi/executor-client.ts";
import type { CheckoutScope } from "../integrations/pi/executor.ts";
import { ThreadCache } from "../integrations/pi/thread-cache.ts";
import {
  batchNoticeBody,
  type Thread,
  Workspace,
} from "../integrations/pi/workspace.ts";

const scope: CheckoutScope = {
  project: "/repo",
  directory: "/state",
  checkout: { repo_key: "repo-key", worktree_key: "wt-key", name: "repo" },
};

const thread = (id: string, values: Partial<Thread> = {}): Thread => ({
  id,
  project_id: "proj-1",
  worktree_id: "wt-1",
  title: id,
  status: "open",
  author_kind: "human",
  author_label: null,
  seen_seq: 0,
  last_seq: 13,
  content_seq: 13,
  origin_thread_id: null,
  created_at: 1000,
  unread: false,
  unsent: true,
  delivery: null,
  ...values,
});

function fixture(failThread = "") {
  const calls: { tool: string; input: Record<string, unknown> }[] = [];
  const generations = new Map<string, number>();
  const call: ExecutorCall = async <T>(
    tool: string,
    input: Record<string, unknown>,
  ) => {
    calls.push({ tool, input });
    assert.equal(input.repo_key, scope.checkout.repo_key);
    assert.equal(input.worktree_key, scope.checkout.worktree_key);
    if (tool === "deliveries.send") {
      const ids =
        typeof input.thread_id === "string"
          ? [input.thread_id]
          : (input.thread_ids as string[]);
      if (ids.includes(failThread)) throw new Error("send failed");
      const items = ids
        .filter((id) => id !== "skipped")
        .map((id) => {
          const generation = (generations.get(id) ?? 0) + 1;
          generations.set(id, generation);
          return {
            thread_id: id,
            delivery_id: `del-${id}`,
            generation,
            state: "sent",
            mode: input.mode,
            target_session: input.target_session,
          };
        });
      const skipped_thread_ids = ids.filter((id) => id === "skipped");
      return { items, skipped_thread_ids, cursor: 50 } as T;
    }
    if (tool === "deliveries.deliver_queued") {
      const tid = input.thread_id as string;
      return {
        items:
          tid === "queued-thread"
            ? [
                {
                  thread_id: tid,
                  delivery_id: "del-queued",
                  generation: 2,
                  state: "sent",
                  mode: "queue",
                  target_session: input.target_session,
                },
              ]
            : [],
        cursor: 51,
      } as T;
    }
    throw new Error(`unexpected tool ${tool}`);
  };
  return { calls, workspace: new Workspace(scope, "pi-session-1", call) };
}

test("send all saves only ready threads and submits one COMMENTRY_BATCH to the current Pi session", async () => {
  const { workspace, calls } = fixture();
  const signals: { mode: string; prompt: string }[] = [];
  const tracked: string[] = [];
  const result = await workspace.send(
    [
      thread("a"),
      thread("b"),
      thread("draft", { status: "draft" }),
      thread("resolved", { status: "resolved" }),
      thread("sent", { unsent: false }),
      thread("a"),
    ],
    "queue",
    (prompt, mode) => signals.push({ prompt, mode }),
    (id) => tracked.push(id),
  );
  assert.deepEqual(tracked, ["a", "b"]);
  assert.equal(result, 2);
  assert.equal(signals.length, 1);
  assert.equal(signals[0]!.mode, "queue");
  const prompt = signals[0]!.prompt;
  assert.match(prompt, /^COMMENTRY_BATCH\n/);
  assert.deepEqual(JSON.parse(prompt.split("\n").at(-1)!), {
    items: ["a", "b"].map((id) => ({
      thread_id: id,
      delivery_id: `del-${id}`,
      generation: 1,
    })),
  });
  assert.deepEqual(
    calls.map((x) => x.tool),
    ["deliveries.send"],
  );
  assert.deepEqual(calls[0]?.input.thread_ids, ["a", "b"]);
  assert.equal(calls[0]?.input.target_session, "pi-session-1");
  assert.equal(calls[0]?.input.include_drafts, false);
});

test("an interrupted send or uncertain Pi submission never replays a write", async () => {
  const before = fixture("b");
  await assert.rejects(
    () =>
      before.workspace.send([thread("a"), thread("b")], "queue", () =>
        assert.fail("do not submit a failed chunk"),
      ),
    /send failed/,
  );
  assert.equal(before.calls.length, 1);
  const after = fixture();
  await assert.rejects(
    () =>
      after.workspace.send([thread("a")], "queue", () => {
        throw new Error("lost acknowledgement");
      }),
    /Submission uncertain/,
  );
  assert.equal(after.calls.length, 1);
});

test("a failed later chunk preserves earlier submitted thread IDs", async () => {
  const { workspace } = fixture("later");
  const first = Array.from({ length: 25 }, (_, i) => `ready-${i}`);
  const tracked: string[] = [];
  await assert.rejects(
    workspace.send(
      [...first, "later"].map((id) => thread(id)),
      "queue",
      () => {},
      (id) => tracked.push(id),
    ),
    /25 already submitted/,
  );
  assert.deepEqual(tracked, first);
});

test("continues past skipped threads into a later chunk and reports skipped count", async () => {
  const { workspace } = fixture();
  const readyIds = Array.from({ length: 25 }, (_, i) => `ready-${i}`);
  const tracked: string[] = [];
  const batches: string[][] = [];
  await assert.rejects(
    workspace.send(
      ["skipped", ...readyIds].map((id) => thread(id)),
      "queue",
      (prompt) =>
        batches.push(
          JSON.parse(prompt.split("\n").at(-1)!).items.map(
            (item: { thread_id: string }) => item.thread_id,
          ),
        ),
      (id) => tracked.push(id),
    ),
    /25 already submitted.*Skipped 1/,
  );
  assert.deepEqual(batches, [readyIds.slice(0, 24), readyIds.slice(24)]);
  assert.deepEqual(tracked, readyIds);
});

test("deliverQueued marks queued thread deliveries sent to this session", async () => {
  const { workspace, calls } = fixture();
  const submitted: string[] = [];
  const tracked: string[] = [];
  const count = await workspace.deliverQueued(
    thread("queued-thread"),
    (prompt) => submitted.push(prompt),
    (id) => tracked.push(id),
  );
  assert.equal(count, 1);
  assert.deepEqual(tracked, ["queued-thread"]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.tool, "deliveries.deliver_queued");
  assert.equal(calls[0]?.input.thread_id, "queued-thread");
  assert.equal(calls[0]?.input.target_session, "pi-session-1");
  assert.deepEqual(JSON.parse(submitted[0]!.split("\n").at(-1)!), {
    items: [
      {
        thread_id: "queued-thread",
        delivery_id: "del-queued",
        generation: 2,
      },
    ],
  });
});

test("opens and refreshes the inbox with inbox.sync", async () => {
  const cursors: unknown[] = [];
  const workspace = new Workspace(
    scope,
    "runtime",
    async <T>(tool: string, input: Record<string, unknown>) => {
      assert.equal(tool, "inbox.sync");
      assert.equal(input.repo_key, scope.checkout.repo_key);
      assert.equal(input.worktree_key, scope.checkout.worktree_key);
      cursors.push(input.after);
      if (input.after !== undefined) {
        return { unchanged: true, cursor: 21 } as T;
      }
      return {
        unchanged: false,
        cursor: 21,
        threads: [
          thread("resolved", { status: "resolved", last_seq: 20 }),
          thread("open", { last_seq: 13, content_seq: 13 }),
        ],
        next: null,
        thread: {
          summary: thread("open", { last_seq: 13, content_seq: 13 }),
          messages: [{ id: "old" }, { id: "new" }],
        },
      } as T;
    },
  );
  const opened = await workspace.view({
    selected: "open",
    includeHistory: true,
    cached: {},
  });
  assert.ok("catalog" in opened);
  assert.deepEqual(
    opened.catalog.items.map((t) => t.id),
    ["open", "resolved"],
  );
  assert.deepEqual(opened.history, {
    id: "open",
    cursor: 21,
    content: 13,
    messages: [{ id: "old" }, { id: "new" }],
  });
  assert.deepEqual(
    await workspace.view({
      after: opened.catalog.cursor,
      selected: "open",
      includeHistory: true,
      cached: { open: 13 },
    }),
    { unchanged: true, cursor: 21 },
  );
  assert.deepEqual(cursors, [undefined, 21]);
});

test("keeps the first catalog cursor when activity occurs during pagination", async () => {
  const workspace = new Workspace(
    scope,
    "runtime",
    async <T>(tool: string, input: Record<string, unknown>) => {
      assert.equal(tool, "inbox.sync");
      if (!input.after_id) {
        return {
          unchanged: false,
          cursor: 14,
          threads: [thread("first")],
          next: "first",
        } as T;
      }
      assert.equal(input.after_id, "first");
      return {
        unchanged: false,
        cursor: 19,
        threads: [thread("second")],
        next: null,
      } as T;
    },
  );
  const read = await workspace.view({
    includeHistory: false,
    cached: {},
  });
  assert.ok("catalog" in read);
  assert.deepEqual(
    read.catalog.items.map((t) => t.id),
    ["first", "second"],
  );
  assert.equal(read.catalog.cursor, 14);
});

test("cache keeps newer history and advances cursors without lease deadlines", () => {
  const cache = new ThreadCache();
  cache.update({ cursor: 19, items: [thread("selected")] });
  assert.equal(cache.after(false), 19);
  assert.equal(cache.after(true), undefined);
  cache.advance(25);
  assert.equal(cache.after(false), 25);
  cache.update({ cursor: 18, items: [] });
  assert.equal(cache.catalog?.items[0]?.id, "selected");
  const latest = { id: "selected", cursor: 15, content: 15, messages: [] };
  cache.remember(latest);
  cache.remember({ id: "selected", cursor: 13, content: 13, messages: [] });
  assert.equal(cache.history("selected"), latest);
  assert.deepEqual(cache.versions(), { selected: 15 });
});

test("recovers a sent delivery after a failed local submit without letting bulk send resend in-flight threads", async () => {
  const { workspace, calls } = fixture();
  const submitted: { prompt: string; mode: string }[] = [];
  const tracked: string[] = [];

  await assert.rejects(
    () =>
      workspace.send([thread("stuck")], "queue", () => {
        throw new Error("local submit failed");
      }),
    /Submission uncertain/,
  );
  assert.equal(calls.length, 1);

  const sentThread = thread("stuck", {
    unsent: false,
    delivery: {
      id: "del-stuck",
      state: "sent",
      generation: 1,
      mode: "queue",
      target_session: "pi-session-1",
    },
  });

  // Bulk send (S) stays restricted to ready threads and never re-sends in-flight deliveries.
  assert.equal(
    await workspace.send([sentThread], "queue", () =>
      assert.fail("bulk send must not resend sent threads"),
    ),
    0,
  );
  assert.equal(calls.length, 1);

  // Single-thread resend (s/t) calls deliveries.send with explicit thread_id, bumps generation, and submits cleanly.
  const resent = await workspace.resend(
    sentThread,
    "steer",
    (prompt, mode) => submitted.push({ prompt, mode }),
    (id) => tracked.push(id),
  );
  assert.equal(resent, 1);
  assert.deepEqual(tracked, ["stuck"]);
  assert.equal(calls[1]?.tool, "deliveries.send");
  assert.equal(calls[1]?.input.thread_id, "stuck");
  assert.equal(calls[1]?.input.thread_ids, undefined);
  assert.equal(calls[1]?.input.mode, "steer");
  assert.equal(submitted[0]?.mode, "steer");
  assert.deepEqual(JSON.parse(submitted[0]!.prompt.split("\n").at(-1)!), {
    items: [
      {
        thread_id: "stuck",
        delivery_id: "del-stuck",
        generation: 2,
      },
    ],
  });

  // deliverSaved (d) also recovers a sent delivery using its saved mode and delegates queued deliveries.
  const recovered = await workspace.deliverSaved(
    sentThread,
    (prompt, mode) => submitted.push({ prompt, mode }),
    (id) => tracked.push(id),
  );
  assert.equal(recovered, 1);
  assert.equal(calls[2]?.tool, "deliveries.send");
  assert.equal(calls[2]?.input.thread_id, "stuck");
  assert.equal(calls[2]?.input.mode, "queue");
  assert.deepEqual(JSON.parse(submitted[1]!.prompt.split("\n").at(-1)!), {
    items: [
      {
        thread_id: "stuck",
        delivery_id: "del-stuck",
        generation: 3,
      },
    ],
  });

  const queuedDelivered = await workspace.deliverSaved(
    thread("queued-thread", {
      unsent: false,
      delivery: {
        id: "del-queued",
        state: "queued",
        generation: 1,
        mode: "queue",
        target_session: null,
      },
    }),
    (prompt, mode) => submitted.push({ prompt, mode }),
  );
  assert.equal(queuedDelivered, 1);
  assert.equal(calls[3]?.tool, "deliveries.deliver_queued");

  // Working, resolved, or draft threads cannot be resent.
  const callsBeforeIneligible = calls.length;
  assert.equal(
    await workspace.resend(
      thread("working", {
        unsent: false,
        delivery: {
          id: "del-w",
          state: "working",
          generation: 1,
          mode: "queue",
          target_session: "pi-session-1",
        },
      }),
      "queue",
      () => assert.fail("working delivery must not resend"),
    ),
    0,
  );
  assert.equal(calls.length, callsBeforeIneligible);
});

test("workspace.thread reads the latest coherent snapshot without poisoning ThreadCache", async () => {
  const calls: { tool: string; input: Record<string, unknown> }[] = [];
  let reads = 0;
  const workspace = new Workspace(
    scope,
    "pi-session-1",
    async <T>(tool: string, input: Record<string, unknown>) => {
      calls.push({ tool, input });
      assert.equal(tool, "inbox.thread");
      assert.equal(
        Object.hasOwn(input, "snapshot"),
        false,
        "workspace.thread must not send a stale snapshot cutoff",
      );
      reads += 1;
      if (reads === 1) {
        // Simulate a defensive truncated snapshot response where snapshot < content_seq.
        return {
          thread: thread("t1", { last_seq: 20, content_seq: 20 }),
          messages: [{ id: "m1", body: "First" }],
          snapshot: 13,
        } as T;
      }
      return {
        thread: thread("t1", { last_seq: 20, content_seq: 20 }),
        messages: [
          { id: "m1", body: "First" },
          { id: "m2", body: "Second" },
        ],
        snapshot: 20,
      } as T;
    },
  );

  const cache = new ThreadCache();
  const staleSummary = thread("t1", { last_seq: 13, content_seq: 13 });

  const first = await workspace.thread(staleSummary);
  assert.deepEqual(calls[0], {
    tool: "inbox.thread",
    input: { thread_id: "t1" },
  });
  assert.equal(first.content, 13);
  cache.remember(first);

  // Because content was not poisoned to 20, the later coherent read replaces it.
  const second = await workspace.thread(
    thread("t1", { last_seq: 20, content_seq: 20 }),
  );
  assert.equal(second.content, 20);
  assert.equal(second.messages.length, 2);
  cache.remember(second);
  assert.equal(cache.history("t1")?.messages.length, 2);
  assert.equal(cache.history("t1")?.content, 20);

  // Even at the same content_seq, ThreadCache accepts a strictly newer snapshot cursor and ignores older ones.
  const cache2 = new ThreadCache();
  const olderSnapshot = {
    id: "t2",
    cursor: 13,
    content: 20,
    messages: [{ id: "m1" }] as never[],
  };
  const newerSnapshot = {
    id: "t2",
    cursor: 20,
    content: 20,
    messages: [{ id: "m1" }, { id: "m2" }] as never[],
  };
  cache2.remember(olderSnapshot);
  cache2.remember(newerSnapshot);
  assert.equal(cache2.history("t2"), newerSnapshot);
  cache2.remember(olderSnapshot);
  assert.equal(cache2.history("t2"), newerSnapshot);
});

test("COMMENTRY_BATCH notice matches the Commentry Executor skill contract", () => {
  const skill = readFileSync(
    "integrations/executor/skills/commentry/SKILL.md",
    "utf8",
  );
  assert.match(batchNoticeBody, /^COMMENTRY_BATCH\n/);
  assert.doesNotMatch(batchNoticeBody, /v2|V2/);
  for (const token of [
    "COMMENTRY_BATCH",
    "deliveries.ack",
    "deliveries.finish",
    "delivery_id",
    "generation",
  ]) {
    assert.ok(skill.includes(token), `skill missing ${token}`);
    assert.ok(batchNoticeBody.includes(token), `notice missing ${token}`);
  }
  assert.ok(skill.includes("deliveries.get"), "skill missing deliveries.get");
});
