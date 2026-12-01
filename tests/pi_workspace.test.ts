import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ThreadCache } from "../integrations/pi/thread-cache.ts";
import {
  batchNoticeBody,
  defaultLeaseMs,
  type Thread,
  Workspace,
} from "../integrations/pi/workspace.ts";

const scope = {
  workspace: "workspace",
  project_id: "project",
  identity: "identity",
};
const thread = (id: string, values: Partial<Thread> = {}): Thread => ({
  id,
  title: id,
  last_change: 13,
  resolved: false,
  pending: false,
  unread: false,
  unsent: true,
  ...values,
});

function fixture(failClaim = "") {
  const calls: { route: string; input: Record<string, unknown> }[] = [];
  const workspace = new Workspace(
    scope,
    "runtime-1",
    async <T>(route: string, input: Record<string, unknown>) => {
      calls.push({ route, input });
      assert.equal(input.workspace, scope.workspace);
      assert.equal(input.identity, scope.identity);
      const makeRequest = (id: string) => ({
        id,
        thread_id: id.replace("request-", ""),
        recipient_session_id: id.endsWith("elsewhere") ? "other" : "session",
        mode: "queue",
        state: "open",
        attempt: null,
      });
      let value: unknown;
      switch (route) {
        case "v2.sessions.register":
          value = { id: "session" };
          break;
        case "v2.requests.send_batch":
          value = {
            items: (input.thread_ids as string[]).map((id) =>
              id === "rejected"
                ? { request_id: null, error: "known rejection" }
                : { request_id: id === "elsewhere" ? null : `request-${id}` },
            ),
          };
          break;
        case "v2.requests.pending":
          value = {
            items: [
              makeRequest("request-local"),
              makeRequest("request-elsewhere"),
            ],
            cursor: 1,
            has_more: false,
          };
          break;
        case "v2.requests.claim_batch": {
          const ids = input.request_ids as string[];
          if (ids.includes(failClaim)) throw new Error("claim failed");
          value = {
            items: ids.map((id) => ({
              thread_id: makeRequest(id).thread_id,
              request_id: id,
              attempt_id:
                id === "request-claimed-elsewhere" ? null : `attempt-${id}`,
            })),
          };
          break;
        }
        default:
          throw new Error(`unexpected route ${route}`);
      }
      return value as T;
    },
  );
  return { calls, workspace };
}

test("send all saves only ready threads and submits one batch to the current Pi session", async () => {
  const { workspace, calls } = fixture();
  const signals: { mode: string; prompt: string }[] = [];
  const tracked: string[] = [];
  const result = await workspace.send(
    [
      thread("a"),
      thread("b"),
      thread("draft", { pending: true }),
      thread("resolved", { resolved: true }),
      thread("sent", { unsent: false }),
      thread("a"),
      thread("elsewhere"),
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
  assert.match(prompt, /^COMMENTRY_BATCH_V2\n/);
  assert.deepEqual(
    JSON.parse(prompt.split("\n").at(-1)!).items,
    ["a", "b"].map((id) => ({
      thread_id: id,
      request_id: `request-${id}`,
      attempt_id: `attempt-request-${id}`,
    })),
  );
  assert.deepEqual(
    calls.map((x) => x.route),
    [
      "v2.sessions.register",
      "v2.requests.send_batch",
      "v2.requests.claim_batch",
    ],
  );
  assert.deepEqual(calls[1]?.input.thread_ids, ["a", "b", "elsewhere"]);
  assert.equal(calls[1]?.input.recipient_session_id, "session");
  assert.deepEqual(calls[2]?.input.request_ids, ["request-a", "request-b"]);
  assert.equal(calls[2]?.input.exact_session, true);
});

test("an interrupted batch claim or uncertain Pi submission never replays a write", async () => {
  const before = fixture("request-b");
  await assert.rejects(
    () =>
      before.workspace.send([thread("a"), thread("b")], "queue", () =>
        assert.fail("do not submit a partial chunk"),
      ),
    /claim failed/,
  );
  assert.equal(before.calls.at(-1)?.route, "v2.requests.claim_batch");
  assert.equal(before.calls.length, 3);
  const after = fixture();
  await assert.rejects(
    () =>
      after.workspace.send([thread("a")], "queue", () => {
        throw Error("lost acknowledgement");
      }),
    /Submission uncertain/,
  );
  assert.equal(after.calls.length, 3);
});

test("a failed later chunk does not discard the earlier submitted thread IDs", async () => {
  const { workspace } = fixture("request-later");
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

test("continues past a rejected item and a skipped claim into a later chunk", async () => {
  const { workspace } = fixture();
  const ready = Array.from({ length: 24 }, (_, index) => `ready-${index}`);
  const tracked: string[] = [];
  const batches: string[][] = [];
  await assert.rejects(
    workspace.send(
      ["rejected", "claimed-elsewhere", ...ready].map((id) => thread(id)),
      "queue",
      (prompt) =>
        batches.push(
          JSON.parse(prompt.split("\n").at(-1)!).items.map(
            (item: { thread_id: string }) => item.thread_id,
          ),
        ),
      (id) => tracked.push(id),
    ),
    /24 already submitted.*known rejection/,
  );
  assert.deepEqual(batches, [ready.slice(0, 23), ready.slice(23)]);
  assert.deepEqual(tracked, ready);
});

test("deliver saved claims only pending work already routed to this session", async () => {
  const { workspace, calls } = fixture();
  assert.equal(await workspace.deliverSaved(thread("local"), () => {}), 1);
  assert.equal(
    calls.find((x) => x.route === "v2.requests.pending")?.input.thread_id,
    "local",
  );
  assert.deepEqual(
    calls.find((x) => x.route === "v2.requests.claim_batch")?.input.request_ids,
    ["request-local"],
  );
  assert.ok(!calls.some((x) => x.route === "v2.requests.send_batch"));
});

test("opens and refreshes the inbox with the shared tool", async () => {
  const cursors: unknown[] = [];
  const workspace = new Workspace(
    scope,
    "runtime",
    async <T>(route: string, input: Record<string, unknown>) => {
      assert.equal(route, "v2.inbox.open");
      assert.equal(input.project_id, scope.project_id);
      assert.equal(input.workspace, scope.workspace);
      assert.equal(input.identity, scope.identity);
      assert.deepEqual(input.fallback, { order: "recent" });
      assert.deepEqual(input.history, {
        order: "recent",
        known_content_versions: {},
      });
      cursors.push(input.after);
      if (input.after !== undefined) return { unchanged: true } as T;
      return {
        catalog: {
          items: [
            thread("resolved", { resolved: true, last_change: 20 }),
            thread("open"),
          ],
          next: null,
          snapshot: 21,
        },
        viewer: { actor_id: "viewer" },
        thread: thread("open"),
        history: { items: [{ id: "new" }, { id: "old" }], snapshot: 13 },
      } as T;
    },
  );
  const request = {
    defaultSelection: "project" as const,
    includeHistory: true,
    cached: {},
  };
  const opened = await workspace.view(request);
  assert.ok("catalog" in opened);
  assert.equal(opened.catalog.viewer, "viewer");
  assert.deepEqual(
    opened.catalog.items.map((t) => t.id),
    ["open", "resolved"],
  );
  assert.deepEqual(opened.history, {
    id: "open",
    cursor: 13,
    messages: [{ id: "old" }, { id: "new" }],
  });
  assert.deepEqual(
    await workspace.view({ ...request, after: opened.catalog.cursor }),
    { unchanged: true },
  );
  assert.deepEqual(cursors, [undefined, 21]);
});

test("keeps the first catalog cursor when activity occurs during pagination", async () => {
  const workspace = new Workspace(
    scope,
    "runtime",
    async <T>(route: string, input: Record<string, unknown>) => {
      if (route === "v2.inbox.open") {
        return {
          catalog: { items: [thread("first")], next: "first", snapshot: 14 },
          viewer: { actor_id: "viewer" },
        } as T;
      }
      assert.equal(route, "v2.threads.list");
      assert.equal(input.after_id, "first");
      return { items: [thread("second")], next: null, snapshot: 19 } as T;
    },
  );
  const read = await workspace.view({
    defaultSelection: "project",
    includeHistory: true,
    cached: {},
  });
  assert.ok("catalog" in read);
  assert.deepEqual(
    read.catalog.items.map((t) => t.id),
    ["first", "second"],
  );
  assert.equal(read.catalog.cursor, 14);
});

test("cache keeps newer history and forces a catalog read when a lease expires", () => {
  const cache = new ThreadCache();
  cache.update(
    {
      viewer: "viewer",
      cursor: 19,
      items: [thread("selected", { delivery_expires_in_ms: 50 })],
    },
    100,
  );
  assert.equal(cache.after(false, 149), 19);
  assert.equal(cache.after(false, 150), undefined);
  assert.equal(cache.after(true, 100), undefined);
  cache.update({ viewer: "viewer", cursor: 18, items: [] }, 130);
  assert.equal(cache.catalog?.items[0]?.id, "selected");
  const latest = { id: "selected", cursor: 15, messages: [] };
  cache.remember(latest);
  cache.remember({ id: "selected", cursor: 13, messages: [] });
  assert.equal(cache.history("selected"), latest);
  assert.deepEqual(cache.versions(), { selected: 15 });
});

test("Pi delivery notice text and lease duration match Go agent delivery", () => {
  const goSource = readFileSync("agent/workspace.go", "utf8");
  const noticeMatch = goSource.match(/batchNoticeBody\s*=\s*`([\s\S]*?)`/);
  const leaseMatch = goSource.match(/defaultLeaseMS\s*=\s*(\d+)/);
  assert.ok(noticeMatch, "expected batchNoticeBody in agent/workspace.go");
  assert.ok(leaseMatch, "expected defaultLeaseMS in agent/workspace.go");
  assert.equal(batchNoticeBody, noticeMatch[1]);
  assert.equal(defaultLeaseMs, Number(leaseMatch[1]));
});
