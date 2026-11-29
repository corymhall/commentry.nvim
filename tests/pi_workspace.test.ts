import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  readBinding,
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
        case "v2.requests.send":
          value = { id: `request-${input.thread_id}` };
          break;
        case "v2.requests.get":
          value = makeRequest(String(input.request_id));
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
        case "v2.requests.claim": {
          if (input.request_id === failClaim) throw new Error("claim failed");
          value = { attempt: { id: `attempt-${input.request_id}` } };
          break;
        }
        case "v2.requests.release":
          value = { cursor: 4 };
          break;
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
  );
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
    calls
      .filter((x) => x.route === "v2.requests.send")
      .map((x) => x.input.thread_id),
    ["a", "b", "elsewhere"],
  );
  assert.ok(
    calls
      .filter((x) => x.route === "v2.requests.send")
      .every((x) => x.input.recipient_session_id === "session"),
  );
});

test("a pre-submission claim error releases known claims but uncertain Pi submission does not", async () => {
  const before = fixture("request-b");
  await assert.rejects(
    () =>
      before.workspace.send([thread("a"), thread("b")], "queue", () =>
        assert.fail("do not submit a partial chunk"),
      ),
    /claim failed/,
  );
  assert.equal(before.calls.at(-1)?.input.attempt_id, "attempt-request-a");
  assert.equal(before.calls.at(-1)?.route, "v2.requests.release");
  const after = fixture();
  await assert.rejects(
    () =>
      after.workspace.send([thread("a")], "queue", () => {
        throw Error("lost acknowledgement");
      }),
    /Submission uncertain/,
  );
  assert.ok(!after.calls.some((x) => x.route === "v2.requests.release"));
});

test("deliver saved claims only pending work already routed to this session", async () => {
  const { workspace, calls } = fixture();
  assert.equal(await workspace.deliverSaved(thread("local"), () => {}), 1);
  assert.equal(
    calls.find((x) => x.route === "v2.requests.pending")?.input.thread_id,
    "local",
  );
  assert.deepEqual(
    calls
      .filter((x) => x.route === "v2.requests.claim")
      .map((x) => x.input.request_id),
    ["request-local"],
  );
  assert.ok(!calls.some((x) => x.route === "v2.requests.send"));
});

test("continues the project list after the first page without sending a null cursor", async () => {
  const workspace = new Workspace(
    scope,
    "runtime-1",
    async <T>(route: string, input: Record<string, unknown>) => {
      assert.equal(route, "v2.threads.list");
      assert.equal(input.project_id, "project");
      if (!Object.hasOwn(input, "after_id"))
        return { items: [thread("first")], next: "first" } as T;
      assert.equal(input.after_id, "first");
      return { items: [thread("second")], next: null } as T;
    },
  );
  assert.deepEqual(
    (await workspace.list()).map((t) => t.id),
    ["first", "second"],
  );
});

test("read the bound Neovim checkout without inventing a workspace", async () => {
  const root = await mkdtemp(join(tmpdir(), "commentry-pi-bind-"));
  try {
    const env = { XDG_STATE_HOME: root, NVIM_APPNAME: "review-nvim" };
    const dir = join(root, env.NVIM_APPNAME, "commentry", "v2");
    const checkout = "/work/tree";
    const hash = createHash("sha256")
      .update(JSON.stringify([checkout]))
      .digest("hex");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, `binding-${hash}.json`), JSON.stringify(scope));
    assert.deepEqual(await readBinding(checkout, env), scope);
    await assert.rejects(
      () => readBinding("/other/tree", env),
      /Bind this checkout/,
    );
  } finally {
    await rm(root, { recursive: true });
  }
});
