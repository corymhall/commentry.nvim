import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAppHandler, hostContext } from "apps/host";
import app from "../integrations/executor/index.ts";
import { database } from "./executor_sql.ts";

const dispatch = createAppHandler(app);
const migrationDir = new URL(
  "../integrations/executor/migrations/",
  import.meta.url,
);
const files = readdirSync(migrationDir)
  .filter((name) => name.endsWith(".sql"))
  .sort()
  .map((name) => ({
    path: "migrations/" + name,
    content: readFileSync(new URL(name, migrationDir), "utf8"),
  }));
type Input = Record<string, unknown>;
type Client = (tool: string, input?: Input) => Promise<any>;

async function invoke(
  storage: ReturnType<typeof database>["storage"],
  accounts: Parameters<typeof hostContext>[0],
  command: Input,
  migrations = files,
) {
  const response = await dispatch(
    new Request("https://executor.invalid/", {
      method: "POST",
      body: JSON.stringify(command),
    }),
    { ...hostContext(accounts), storage, files: migrations },
  );
  const result = await response.json();
  if (!response.ok || !result.ok)
    throw new Error(JSON.stringify(result.error ?? result));
  return result.value;
}

async function fixture(t: TestContext, filename = ":memory:") {
  let db = database(filename);
  let appFiles = files;
  t.after(() => db.close());
  const empty = { app: {}, user: { commentryIdentity: [] } };
  await invoke(db.storage, empty, { operation: "migrate" });
  const declaration = await invoke(db.storage, empty, {
    operation: "requirements",
  });
  const provider = declaration.accounts.user.commentryIdentity.definition;
  let nextNumber = 0;
  const nextAccountId = () => "acc_" + String(++nextNumber).padStart(32, "0");
  function client(ids = [nextAccountId()]): Client {
    const accounts = {
      app: {},
      user: {
        commentryIdentity: ids.map((id) => ({
          id,
          provider,
          method: "executor",
          fields: {},
        })),
      },
    };
    return (tool, input = {}) =>
      invoke(
        db.storage,
        accounts,
        { operation: "call", tool: "v2." + tool, input },
        appFiles,
      );
  }
  const ownerAccount = nextAccountId();
  const owner = client([ownerAccount]);
  const { workspace, actor_id } = await owner("workspaces.create", {
    name: "Workbench",
    actor_name: "User",
    key: "bootstrap",
  });
  let key = 0;
  function within(client: Client): Client {
    return (tool, input = {}) =>
      client(tool, { workspace, key: "write-" + ++key, ...input });
  }
  const api = within(owner);
  async function member(name: string, kind = "agent", role = "member") {
    const connection = client();
    const { fingerprints } = await connection("identities");
    const actor = await api("members.add", {
      name,
      kind,
      role,
      fingerprint: fingerprints[0],
    });
    return { connection, api: within(connection), actor: actor.id };
  }
  return {
    db,
    client,
    owner,
    workspace,
    actor_id,
    api,
    member,
    resumeOwner: () => within(client([ownerAccount])),
    deployRecoveryGrant(grant: Input) {
      appFiles = [
        ...files,
        { path: "membership-recovery.json", content: JSON.stringify(grant) },
      ];
    },
    async reopen() {
      db.close();
      db = database(filename);
      await invoke(db.storage, empty, { operation: "migrate" });
    },
  };
}

test("agent authorship is visible without changing workspace identity", async (t) => {
  const { api, actor_id, member } = await fixture(t);
  const { id: project_id } = await api("projects.create", { name: "Review" });
  const { id: thread_id } = await api("threads.capture", {
    project_id,
    title: "Codex finding",
    agent_runtime: "codex",
    message: { body: "Captured by Codex" },
    evidence: [
      {
        artifact: {
          media_type: "text/plain",
          encoding: "text",
          data: "example",
          name: "Example",
          path: "example.txt",
        },
      },
    ],
  });
  const { thread } = await api("threads.get", { thread_id });
  assert.equal(thread.actor_id, actor_id);
  assert.equal(thread.agent, "codex");
  assert.equal(thread.unread, true);
  assert.equal(thread.unsent, false);
  const skippedSend = await api("requests.send", { thread_id });
  assert.equal(skippedSend.id, null);
  assert.equal(skippedSend.skipped, true);
  const skippedBatch = await api("requests.send_batch", { project_id });
  assert.deepEqual(skippedBatch.items, []);
  await api("threads.seen", { thread_id, cursor: thread.last_change });
  assert.equal((await api("threads.get", { thread_id })).thread.unread, false);

  const locations = () => api("threads.locations", { project_id });
  assert.equal((await locations()).items[0].latest.author, "codex");
  const human = await api("messages.post", { thread_id, body: "Human reply" });
  assert.equal((await locations()).items[0].latest.author, "You");
  const afterHuman = (await api("threads.get", { thread_id })).thread;
  assert.equal(afterHuman.unread, false);
  assert.equal(afterHuman.unsent, true);
  const sent = await api("requests.send", { thread_id });
  assert.equal(sent.skipped, false);
  assert.equal(
    (await api("requests.get", { request_id: sent.id })).instructions,
    "Human reply",
  );

  const input = {
    thread_id,
    agent_runtime: "pi",
    body: "Pi reply",
    reply_to: human.id,
    key: "pi-reply",
  };
  const reply = await api("messages.post", input);
  const afterAgentReply = (await api("threads.get", { thread_id })).thread;
  assert.equal(afterAgentReply.unread, true);
  assert.equal(afterAgentReply.unsent, false);
  const repeatSend = await api("requests.send", { thread_id });
  assert.equal(repeatSend.id, sent.id);
  assert.equal(repeatSend.skipped, true);
  assert.deepEqual(await api("messages.post", input), reply);
  await assert.rejects(
    api("messages.post", { ...input, agent_runtime: "codex" }),
    /write key already used/,
  );
  await assert.rejects(
    api("messages.post", {
      thread_id,
      body: "Bad label",
      agent_runtime: "Pi bot",
    }),
    /invalid agent_runtime/,
  );
  assert.equal((await locations()).items[0].latest.author, "pi");

  const revise = {
    message_id: reply.id,
    expected_revision: reply.revision_id,
    body: "Revised Pi reply",
  };
  const other = await member("Another member");
  await assert.rejects(
    other.api("messages.revise", revise),
    /message author required/,
  );
  await api("messages.revise", revise);
  const { items } = await api("messages.list", { thread_id });
  assert.deepEqual(
    items.map(({ agent, actor_id: actor }) => [agent, actor]),
    [
      ["codex", actor_id],
      [null, actor_id],
      ["pi", actor_id],
    ],
  );

  const publication = await api("threads.publish", {
    agent_runtime: "pi",
    items: ["one", "two"].map((item_key) => ({
      item_key,
      project_id,
      title: item_key,
      message: { body: item_key },
    })),
  });
  for (const { id } of publication.items) {
    const published = (await api("threads.get", { thread_id: id })).thread;
    assert.equal(published.agent, "pi");
    assert.equal(published.unread, true);
    assert.equal(published.unsent, false);
    assert.equal(
      (await api("messages.list", { thread_id: id })).items[0].agent,
      "pi",
    );
  }
  const batchAfterPublish = await api("requests.send_batch", {
    project_id,
    thread_ids: publication.items.map(({ id }: { id: string }) => id),
  });
  assert.deepEqual(
    batchAfterPublish.items.map(({ status }: { status: string }) => status),
    ["skipped", "skipped"],
  );
});

test("checkouts provision on save, share a repo project, and isolate worktree inboxes", async (t) => {
  const { api } = await fixture(t);
  const checkout = {
    repository_key: "a".repeat(64),
    worktree_key: "b".repeat(64),
    name: "repo",
  };
  const other = { ...checkout, worktree_key: "c".repeat(64) };
  const { name: _name, ...keys } = checkout;
  assert.deepEqual(await api("checkouts.lookup", keys), {
    project_id: null,
    worktree_id: null,
  });
  assert.equal((await api("projects.list")).items.length, 0);
  await assert.rejects(
    api("threads.create", {
      checkout,
      title: "rollback",
      anchors: ["missing"],
    }),
  );
  assert.equal((await api("projects.list")).items.length, 0);
  const a = await api("threads.create", {
    checkout,
    title: "Main",
    key: "first-save",
  });
  assert.deepEqual(
    await api("threads.create", { checkout, title: "Main", key: "first-save" }),
    a,
  );
  const b = await api("threads.capture", {
    checkout: other,
    title: "Topic",
    evidence: [],
  });
  const main = await api("checkouts.lookup", keys);
  assert.equal((await api("projects.list")).items.length, 1);
  assert.equal(main.worktree_id, checkout.worktree_key);
  assert.deepEqual(
    (await api("threads.list", main)).items.map(({ id }: Input) => id),
    [a.id],
  );
  const topic = await api("inbox.open", {
    ...main,
    worktree_id: other.worktree_key,
  });
  assert.deepEqual(
    topic.catalog.items.map(({ id }: Input) => id),
    [b.id],
  );
  const project = await api("threads.list", { project_id: main.project_id });
  assert.deepEqual(
    new Set(project.items.map(({ id }: Input) => id)),
    new Set([a.id, b.id]),
  );
  await api("messages.post", { thread_id: a.id, body: "Main work" });
  await api("messages.post", { thread_id: b.id, body: "Topic work" });
  const wrong = await api("requests.send_batch", {
    ...main,
    thread_ids: [b.id],
  });
  assert.equal(wrong.items[0].status, "skipped");
  const {
    items: [saved],
  } = await api("requests.send_batch", main);
  assert.equal(saved.thread_id, a.id);
  const peek = await api("requests.pending", main);
  assert.deepEqual(
    peek.items.map(({ id }: Input) => id),
    [saved.request_id],
  );
  const session = await api("sessions.register", {
    runtime: "pi",
    host: "test-host",
    external_id: "topic",
  });
  const claims = await api("requests.claim_batch", {
    ...main,
    worktree_id: other.worktree_key,
    request_ids: [saved.request_id],
    session_id: session.id,
    mode: "queue",
  });
  assert.equal(claims.items[0].attempt_id, null);
});

test("runtime selection is scoped to its checkout and actor, and detach is conditional", async (t) => {
  const { api, member } = await fixture(t);
  const { id: project_id } = await api("projects.create", {
    name: "Workspace project",
  });
  const scope = { project_id, checkout_key: "a".repeat(64) };
  const target = {
    id: "rex/block/1",
    harness: "pi",
    rex_session: "rex",
    rex_block: "block",
  };
  assert.deepEqual(await api("runtime_targets.get", scope), {});
  await api("runtime_targets.replace", { ...scope, target });
  assert.deepEqual(await api("runtime_targets.get", scope), { target });
  assert.deepEqual(
    await api("runtime_targets.get", {
      ...scope,
      checkout_key: "b".repeat(64),
    }),
    {},
  );
  const another = await member("Collaborator");
  assert.deepEqual(await another.api("runtime_targets.get", scope), {});
  await assert.rejects(
    api("runtime_targets.replace", { ...scope, expected: "stale" }),
    /selected runtime changed/,
  );
  assert.deepEqual(await api("runtime_targets.get", scope), { target });
  await api("runtime_targets.replace", { ...scope, expected: target.id });
  assert.deepEqual(await api("runtime_targets.get", scope), {});
});

test("workspace access requires a linked identity and does not leak membership", async (t) => {
  const { client, owner, api, workspace, actor_id } = await fixture(t);
  assert.deepEqual(await api("threads.list"), {
    items: [],
    next: null,
    snapshot: 1,
  });
  assert.deepEqual(
    await owner("workspaces.create", {
      name: "Workbench",
      actor_name: "User",
      key: "bootstrap",
    }),
    { workspace, actor_id },
  );
  await assert.rejects(
    client([])("threads.list", { workspace }),
    /workspace is unavailable/,
  );
  const ownerIdentity = (await owner("identities")).fingerprints[0];
  await assert.rejects(
    client()("threads.list", { workspace, identity: ownerIdentity }),
    /identity is not connected/,
  );
  await assert.rejects(api("threads.create", { title: 123 }), /title/);
});

test("one inbox read returns authorized catalog, viewer and optional pinned history without acknowledging it", async (t) => {
  const { api, client, member, workspace } = await fixture(t);
  const { id: project_id } = await api("projects.create", { name: "Inbox" });
  const { id: other_project } = await api("projects.create", { name: "Other" });
  const { id: thread_id } = await api("threads.create", {
    project_id,
    title: "Open conversation",
    message: { body: "First" },
  });
  const { id: closed } = await api("threads.create", {
    project_id,
    title: "Resolved conversation",
    message: { body: "Resolved" },
  });
  const { id: foreign } = await api("threads.create", {
    project_id: other_project,
    title: "Other project",
  });
  let last;
  for (let position = 2; position <= 26; position++)
    last = await api("messages.post", { thread_id, body: String(position) });
  await api("threads.resolve", { thread_id: closed, resolved: true });
  const reader = await member("Viewer", "person", "reader");
  const read = reader.api;
  const open = await read("inbox.open", {
    project_id,
    thread_id: foreign,
    fallback: { order: "recent" },
    history: { order: "recent", include_members: true },
  });
  assert.deepEqual(open.viewer, { actor_id: reader.actor, role: "reader" });
  assert.deepEqual(
    new Set(open.catalog.items.map((row: Input) => row.id)),
    new Set([thread_id, closed]),
  );
  assert.equal(open.thread.id, thread_id);
  assert.equal(open.history.snapshot, last.cursor);
  assert.equal(open.history.items[0].body, "26");
  assert.equal(open.history.items.at(-1).body, "2");
  assert.equal(open.history.has_more, true);
  assert.ok(
    open.members.items.some((actor: Input) => actor.id === reader.actor),
  );
  assert.equal((await read("threads.get", { thread_id })).thread.unread, true);
  assert.deepEqual(
    await read("inbox.open", { project_id, after: open.catalog.snapshot }),
    { unchanged: true },
  );

  const cached = await read("inbox.open", {
    project_id,
    thread_id,
    history: { order: "recent", known_versions: { [thread_id]: last.cursor } },
  });
  assert.equal(cached.history, undefined);
  const paged = await read("inbox.open", {
    project_id,
    limit: 1,
    fallback: { order: "catalog", open_only: true },
    history: { order: "oldest" },
  });
  assert.ok(paged.catalog.next);
  assert.equal(
    paged.history,
    undefined,
    "a fallback cannot select from an incomplete catalog",
  );

  await api("messages.post", { thread_id, body: "Newer than selection" });
  const pinned = await read("inbox.conversation", {
    project_id,
    thread_id,
    snapshot: last.cursor,
    history: { order: "oldest" },
  });
  assert.equal(pinned.history.items[0].body, "First");
  assert.equal(pinned.history.items.at(-1).body, "25");
  assert.equal(pinned.history.snapshot, last.cursor);
  await assert.rejects(
    read("inbox.conversation", {
      project_id,
      thread_id: foreign,
      history: { order: "oldest" },
    }),
    /not in this project/,
  );
  await assert.rejects(
    client([])("inbox.open", { workspace, project_id }),
    /workspace is unavailable/,
  );
});

test("inbox evidence continuation keeps both kinds of evidence at the displayed snapshot", async (t) => {
  const { api } = await fixture(t);
  const { id: project_id } = await api("projects.create", { name: "Review" });
  const { id: thread_id } = await api("threads.create", {
    project_id,
    title: "Review",
  });
  const before = await api("messages.post", { thread_id, body: "before" });
  const after = await api("messages.post", { thread_id, body: "after" });
  const a = await api("anchors.create", { revision_id: before.revision_id });
  const b = await api("anchors.create", { revision_id: after.revision_id });
  await api("threads.attach", { thread_id, anchor_id: a.id });
  for (const label of ["one", "two", "three", "four"])
    await api("comparisons.create", {
      thread_id,
      label,
      before_id: a.id,
      after_id: b.id,
    });
  const { detail } = await api("inbox.open", {
    project_id,
    thread_id,
    history: { order: "oldest", include_evidence: true },
  });
  assert.deepEqual(
    detail.anchors.map((row: Input) => row.anchor_id),
    [a.id],
  );
  assert.deepEqual(
    detail.comparisons.map((row: Input) => row.label),
    ["one", "two", "three"],
  );
  assert.deepEqual(
    detail.evidence.map((row: Input) => row.message.body),
    ["before", "after"],
  );
  assert.equal(detail.has_more, true);
  await api("threads.attach", { thread_id, anchor_id: b.id });
  const continued = await api("inbox.evidence", {
    thread_id,
    snapshot: detail.snapshot,
    after: detail.cursor,
  });
  assert.deepEqual(continued.anchors, []);
  assert.deepEqual(
    continued.comparisons.map((row: Input) => row.label),
    ["four"],
  );
  assert.equal(continued.has_more, false);
});

test("delivery batches preserve routing, stable receipts and explicit recovery", async (t) => {
  const { api } = await fixture(t);
  const { id: project_id } = await api("projects.create", { name: "Batch" });
  const { id: session_id } = await api("sessions.register", {
    runtime: "pi",
    host: "local",
    external_id: "main",
  });
  const { id: other } = await api("sessions.register", {
    runtime: "pi",
    host: "local",
    external_id: "other",
  });
  const create = (title: string) =>
    api("threads.create", { project_id, title, message: { body: title } });
  const alpha = await create("Alpha"),
    beta = await create("Beta"),
    foreign = await create("Other session");
  await api("requests.send", {
    thread_id: foreign.id,
    recipient_session_id: other,
  });
  const input = {
    project_id,
    key: "save-batch",
    thread_ids: [alpha.id, beta.id, foreign.id],
    recipient_session_id: session_id,
  };
  const saved = await api("requests.send_batch", input);
  assert.deepEqual(
    saved.items.map((x: Input) => x.status),
    ["saved", "saved", "skipped"],
  );
  assert.deepEqual(await api("requests.send_batch", input), saved);
  await assert.rejects(
    api("requests.send_batch", { ...input, thread_ids: [alpha.id] }),
    /different input/,
  );
  const claim = {
    project_id,
    key: "claim-batch",
    session_id,
    mode: "queue",
    exact_session: true,
    request_ids: saved.items.slice(0, 2).map((x: Input) => x.request_id),
  };
  const claimed = await api("requests.claim_batch", claim);
  assert.deepEqual(
    claimed.items.map((x: Input) => x.request_id),
    claim.request_ids,
  );
  assert.ok(
    claimed.items.every((x: Input) => typeof x.attempt_id === "string"),
  );
  assert.deepEqual(await api("requests.claim_batch", claim), claimed);
  const duplicate = await api("requests.claim_batch", {
    ...claim,
    key: "fresh-claim",
  });
  assert.deepEqual(
    duplicate.items.map((x: Input) => [x.request_id, x.attempt_id]),
    claim.request_ids.map((id: string) => [id, null]),
  );
  const existing = await api("requests.send_batch", {
    ...input,
    key: "stage-active",
  });
  assert.deepEqual(
    existing.items.map((x: Input) => x.dispatchable),
    [false, false, undefined],
  );
  const request = await api("requests.get", {
    request_id: claim.request_ids[0],
  });
  const now = t.mock.method(Date, "now", () => request.attempt.expires_at + 1);
  const retry = await api("requests.claim_batch", {
    ...claim,
    key: "not-a-handoff",
  });
  assert.deepEqual(
    retry.items.map((x: Input) => [x.request_id, x.attempt_id]),
    claim.request_ids.map((id: string) => [id, null]),
  );
  assert.equal(
    (await api("requests.get", { request_id: claim.request_ids[0] })).attempt
      .id,
    request.attempt.id,
  );
  now.mock.restore();
});

test("ordinary send freezes recent evidence without limiting the thread's history", async (t) => {
  const { api } = await fixture(t);
  const { id: thread_id } = await api("threads.create", {
    title: "Long review",
    message: { body: "Follow up" },
  });
  const version = await api("artifacts.save", {
    media_type: "text/plain",
    encoding: "text",
    name: "Saved capture",
    data: "Saved capture",
  });
  const ids: string[] = [];
  for (let index = 0; index < 17; index++) {
    const anchor = await api("anchors.create", { version_id: version.id });
    await api("threads.attach", { thread_id, anchor_id: anchor.id });
    ids.push(anchor.id);
  }
  const request = await api("requests.send", { thread_id });
  assert.deepEqual(
    new Set((await api("requests.get", { request_id: request.id })).anchors),
    new Set(ids.slice(1)),
  );
  assert.deepEqual(
    (await api("threads.anchors", { thread_id })).items.map(
      (item: Input) => item.anchor_id,
    ),
    ids,
  );
});

test("inbox skips other projects and separates content and path changes from status", async (t) => {
  const { api } = await fixture(t);
  const { id: project_id } = await api("projects.create", { name: "Current" });
  const { id: elsewhere } = await api("projects.create", { name: "Elsewhere" });
  const { id: thread_id } = await api("threads.capture", {
    title: "Review",
    project_id,
    message: { body: "Original" },
    evidence: [
      {
        artifact: {
          media_type: "text/plain",
          encoding: "text",
          data: "sample",
          name: "current.lua",
          path: "current.lua",
        },
      },
    ],
  });
  const initial = await api("inbox.open", { project_id });
  const cursor = initial.catalog.snapshot;
  const content = initial.catalog.items[0].content_change;
  const unrelated = await api("threads.create", {
    title: "Other",
    project_id: elsewhere,
  });
  assert.deepEqual(await api("inbox.open", { project_id, after: cursor }), {
    unchanged: true,
    cursor: unrelated.cursor,
  });
  await api("threads.seen", { thread_id, cursor: content });
  const status = await api("inbox.open", {
    project_id,
    thread_id,
    after: unrelated.cursor,
    paths_after: cursor,
    history: {
      order: "recent",
      known_content_versions: { [thread_id]: content },
    },
  });
  assert.equal(status.history, undefined);
  assert.equal(status.catalog.items[0].content_change, content);
  assert.ok(status.catalog.items[0].last_change > content);
  assert.deepEqual(status.changed_paths, []);
  await api("messages.post", { thread_id, body: "New reply" });
  const replied = await api("inbox.open", {
    project_id,
    thread_id,
    after: status.catalog.snapshot,
    paths_after: status.catalog.snapshot,
    history: {
      order: "recent",
      known_content_versions: { [thread_id]: content },
    },
  });
  assert.equal(replied.history.items[0].body, "New reply");
  assert.deepEqual(replied.changed_paths, ["current.lua"]);
});

test("typed capture is atomic, accepts large input data and retains original evidence on retry", async (t) => {
  const { api } = await fixture(t);
  const { id: project_id } = await api("projects.create", { name: "Capture" });
  const data = "x".repeat(70000) + "selected";
  const input = {
    key: "capture",
    project_id,
    title: "Capture",
    pending: true,
    message: { body: "Review" },
    evidence: [
      {
        artifact: {
          name: "Excerpt",
          encoding: "text",
          media_type: "text/plain",
          path: "file.lua",
          data,
        },
        start: 70000,
        end: data.length,
      },
    ],
  };
  const snapshot = (await api("threads.list", { project_id })).snapshot;
  await assert.rejects(
    api("threads.capture", {
      ...input,
      evidence: [
        input.evidence[0],
        { ...input.evidence[0], end: data.length + 1 },
      ],
    }),
    /anchor|range|end/,
  );
  assert.deepEqual(
    await api("changes", { after: snapshot }).then((x) => x.items),
    [],
  );
  const captured = await api("threads.capture", input);
  assert.deepEqual(await api("threads.capture", input), captured);
  const anchors = await api("threads.anchors", { thread_id: captured.id });
  const [result] = await api("anchors.evidence", {
    anchor_ids: anchors.items.map((x: Input) => x.anchor_id),
  });
  assert.equal(result.version.data, data);
  assert.equal(result.anchor.start, 70000);
  assert.equal(result.anchor.end, data.length);
  assert.equal(
    (await api("threads.get", { thread_id: captured.id })).thread.pending,
    true,
  );
});

test("an operator can restore a sole owner's workspace to a replacement Executor account", async (t) => {
  const { api, actor_id, client, deployRecoveryGrant, owner, workspace } =
    await fixture(t);
  const thread = await api("threads.create", { title: "Keep this discussion" });
  const input = {
    thread_id: thread.id,
    body: "Original reply",
    key: "original",
  };
  const posted = await api("messages.post", input);
  const replacement = client();
  const member = { workspace, actor_id };
  await assert.deepEqual((await replacement("workspaces.list")).items, []);
  await assert.rejects(
    replacement("members.recover", member),
    /recovery is not authorized/,
  );

  deployRecoveryGrant({
    ...member,
    previous_fingerprint: (await owner("identities")).fingerprints[0],
    replacement_fingerprint: (await replacement("identities")).fingerprints[0],
  });
  await assert.rejects(
    client()("members.recover", member),
    /recovery is not authorized/,
  );
  const recovery = await replacement("members.recover", member);
  assert.deepEqual(await replacement("members.recover", member), recovery);
  assert.equal((await replacement("workspaces.list")).items[0].role, "owner");
  const original = await replacement("messages.get", {
    workspace,
    message_id: posted.id,
  });
  assert.equal(original.actor_id, actor_id);
  assert.equal(original.body, "Original reply");
  assert.deepEqual(
    await replacement("messages.post", { workspace, ...input }),
    posted,
  );
  await assert.rejects(
    owner("threads.get", { workspace, thread_id: thread.id }),
    /workspace is unavailable/,
  );
});

test("reports, linked workspaces and curated review collections share one discussion model", async (t) => {
  const { api, member, workspace, client } = await fixture(t);
  const { id: project_id } = await api("projects.create", { name: "Provider" });
  const { id: releases } = await api("collections.create", {
    name: "Releases",
  });
  const { id: triage } = await api("collections.create", {
    name: "Verification",
  });
  const notice = await api("threads.create", {
    title: "Artifacts published; verification failed",
    project_id,
    message: { body: "Verification needs a newer runner." },
  });
  await api("threads.collect", {
    thread_id: notice.id,
    collection_id: releases,
    present: true,
  });
  await api("threads.collect", {
    thread_id: notice.id,
    collection_id: triage,
    present: true,
  });
  for (const collection_id of [releases, triage]) {
    assert.deepEqual(
      (await api("threads.list", { collection_id })).items.map((r) => r.id),
      [notice.id],
    );
  }
  const elsewhere = await api("threads.create", {
    title: "Shared collection from another project",
    collection_ids: [releases],
  });
  const filtered = await api("threads.list", {
    project_id,
    collection_id: releases,
  });
  assert.deepEqual(
    filtered.items.map((item) => item.id),
    [notice.id],
  );
  const first = await api("threads.list", {
    collection_id: releases,
    limit: 1,
  });
  const rest = await api("threads.list", {
    collection_id: releases,
    after_id: first.next,
    limit: 1,
  });
  assert.deepEqual(
    [...first.items, ...rest.items].map((item) => item.id),
    [notice.id, elsewhere.id].sort(),
  );
  assert.deepEqual(
    (await api("requests.list", { thread_id: notice.id })).items,
    [],
  );
  assert.deepEqual(
    (await api("sessions.list", { thread_id: notice.id })).items,
    [],
  );
  const retryInput = {
    title: "Artifacts published; verification failed",
    project_id,
    message: { body: "Verification needs a newer runner." },
    key: "notice-retry",
  };
  const firstWrite = await api("threads.create", retryInput);
  assert.deepEqual(await api("threads.create", retryInput), firstWrite);
  await assert.rejects(
    api("threads.create", { title: "Different", key: "notice-retry" }),
    /different input/,
  );

  const reader = await member("QA", "person", "reader");
  assert.equal(
    (await reader.connection("workspaces.list")).items[0].workspace,
    workspace,
  );
  assert.equal(
    (await reader.api("threads.get", { thread_id: notice.id })).thread.unread,
    true,
  );
  await assert.rejects(
    reader.api("messages.post", { thread_id: notice.id, body: "no" }),
    /write role/,
  );
  await reader.api("threads.seen", {
    thread_id: notice.id,
    cursor: notice.cursor,
  });
  assert.equal(
    (await reader.api("threads.get", { thread_id: notice.id })).thread.unread,
    false,
  );
  await api("members.remove", { actor_id: reader.actor });
  await assert.rejects(
    reader.api("threads.get", { thread_id: notice.id }),
    /workspace is unavailable/,
  );
  assert.deepEqual((await client()("workspaces.list")).items, []);
});

test("original evidence, exact quotes and receipts survive edits and cross-project extraction", async (t) => {
  const { api, client } = await fixture(t);
  const { id: project } = await api("projects.create", {
    name: "Source project",
  });
  const { id: target } = await api("projects.create", {
    name: "Receiving project",
  });
  const { id: repository_id } = await api("repositories.create", {
    name: "repo",
    url: "https://example.invalid/repo",
  });
  const version = await api("artifacts.save", {
    name: "Backfill",
    media_type: "text/plain",
    encoding: "text",
    data: "WHERE id > 0",
    repository_id,
    path: "migration.sql",
    revision: "dirty-worktree",
    side: "old",
    first_line: 240,
  });
  const evidence = await api("anchors.create", {
    version_id: version.id,
    start: 0,
    end: 5,
  });
  const { id: thread_id } = await api("threads.create", {
    title: "Review",
    project_id: project,
    anchors: [evidence.id],
  });
  const question = await api("messages.post", {
    thread_id,
    body: "💡 Batch the backfill",
    anchors: [evidence.id],
  });
  const quote = await api("anchors.create", {
    revision_id: question.revision_id,
    start: 0,
    end: 1,
  });
  const nextVersion = await api("artifacts.save", {
    artifact_id: version.artifact_id,
    media_type: "text/plain",
    encoding: "text",
    data: "WHERE id > 10",
    repository_id,
    path: "migration.sql",
    revision: "new-version",
    base_revision: "old-version",
  });
  const afterAnchor = await api("anchors.create", {
    version_id: nextVersion.id,
  });
  const comparison = await api("comparisons.create", {
    thread_id,
    label: "Backfill change",
    before_id: evidence.id,
    after_id: afterAnchor.id,
  });
  assert.deepEqual((await api("comparisons.list", { thread_id })).items, [
    {
      id: comparison.id,
      label: "Backfill change",
      before_id: evidence.id,
      after_id: afterAnchor.id,
      seq: comparison.cursor,
    },
  ]);
  const versions = await api("artifacts.versions", {
    artifact_id: version.artifact_id,
    after: version.cursor,
  });
  assert.equal(versions.items[0].base_revision, "old-version");
  assert.equal("data" in versions.items[0], false);
  const request = await api("requests.create", {
    thread_id,
    trigger_revision_id: question.revision_id,
    instructions: "Verify the old patch",
    anchors: [evidence.id, quote.id],
  });
  await api("messages.revise", {
    message_id: question.id,
    expected_revision: question.revision_id,
    body: "Use jobs",
  });
  await assert.rejects(
    api("messages.revise", {
      message_id: question.id,
      expected_revision: question.revision_id,
      body: "Stale edit",
    }),
    /revision has changed/,
  );
  const followup = await api("threads.create", {
    title: "Independent check",
    project_id: target,
    origin: { thread_id, anchor_id: quote.id },
    message: {
      body: "",
      reply_to: question.id,
      anchors: [quote.id, evidence.id],
    },
  });
  assert.deepEqual(
    (await api("threads.links", { thread_id: followup.id })).items,
    [{ related_id: thread_id, kind: "derived_from", anchor_id: quote.id }],
  );
  assert.deepEqual(
    (await api("threads.links", { thread_id, incoming: true })).items,
    [{ related_id: followup.id, kind: "derived_from", anchor_id: quote.id }],
  );
  assert.equal(
    (await api("messages.list", { thread_id })).items[0].body,
    "Use jobs",
  );
  assert.equal(
    (await api("messages.revision", { revision_id: question.revision_id }))
      .body,
    "💡 Batch the backfill",
  );
  assert.equal(
    (
      await api("messages.get", {
        message_id: question.id,
        snapshot: question.cursor,
      })
    ).revision_id,
    question.revision_id,
  );
  assert.equal(
    (await api("messages.get", { message_id: question.id })).body,
    "Use jobs",
  );
  assert.equal((await api("anchors.get", { anchor_id: quote.id })).end, 1);
  assert.equal(
    (await api("artifacts.version", { version_id: version.id })).data,
    "WHERE id > 0",
  );
  assert.equal(
    (await api("artifacts.version", { version_id: version.id })).repository_id,
    repository_id,
  );
  assert.equal(
    (await api("artifacts.version", { version_id: nextVersion.id })).data,
    "WHERE id > 10",
  );
  const binary = await api("artifacts.save", {
    name: "Recorded trace",
    media_type: "application/octet-stream",
    encoding: "base64",
    data: "AQID",
  });
  assert.equal(
    (await api("artifacts.version", { version_id: binary.id })).data,
    "AQID",
  );
  await assert.rejects(
    api("anchors.create", { version_id: binary.id, start: 0, end: 1 }),
    /only text supports an anchor range/,
  );
  assert.deepEqual(
    (await api("requests.get", { request_id: request.id })).anchors,
    [evidence.id, quote.id],
  );
  assert.equal(
    (await api("requests.history", { request_id: request.id, thread_id }))
      .items[0].body,
    "💡 Batch the backfill",
  );

  const other = client();
  const outside = await other("workspaces.create", {
    key: "other",
    name: "Other",
    actor_name: "Other",
  });
  await assert.rejects(
    other("artifacts.version", {
      workspace: outside.workspace,
      version_id: version.id,
    }),
    /unknown artifact version/,
  );
  await assert.rejects(
    other("threads.create", {
      workspace: outside.workspace,
      key: "bad",
      title: "Bad",
      anchors: [evidence.id],
    }),
    /unknown anchors/,
  );
  assert.deepEqual(
    (await other("threads.list", { workspace: outside.workspace })).items,
    [],
  );
});

test("publication atomically creates distinct review topics and returns stable receipts", async (t) => {
  const { api } = await fixture(t);
  const { id: collection } = await api("collections.create", {
    name: "Review",
  });
  const before = await api("changes");
  await assert.rejects(
    api("threads.publish", {
      key: "batch",
      items: [
        {
          item_key: "first",
          title: "Concurrency",
          collection_ids: [collection],
        },
        {
          item_key: "second",
          title: "Argument validation",
          anchors: ["missing-attachment"],
        },
      ],
    }),
    /unknown anchors/,
  );
  assert.deepEqual(await api("changes"), before);
  const input = {
    key: "batch",
    items: [
      { item_key: "first", title: "Concurrency", collection_ids: [collection] },
      {
        item_key: "second",
        title: "Argument validation",
        collection_ids: [collection],
      },
    ],
  };
  const published = await api("threads.publish", input);
  assert.deepEqual(await api("threads.publish", input), published);
  assert.equal(published.items.length, 2);
  assert.equal(
    (await api("threads.list", { collection_id: collection })).items.length,
    2,
  );
});

test("pagination and the change feed keep reading, editing and delivery independent", async (t) => {
  const { api, member } = await fixture(t);
  const thread = await api("threads.create", { title: "Deployment approval" });
  const proposal = await api("messages.post", {
    thread_id: thread.id,
    body: "May I publish revision A?",
  });
  const { api: reviewer } = await member("Reviewer", "person");
  const first = await reviewer("messages.list", {
    thread_id: thread.id,
    limit: 1,
  });
  const yes = await reviewer("messages.post", {
    thread_id: thread.id,
    body: "Yes",
    reply_to: proposal.id,
  });
  await reviewer("requests.create", {
    thread_id: thread.id,
    instructions: "Apply approved revision A",
    trigger_revision_id: yes.revision_id,
  });
  const remaining = await reviewer("messages.list", {
    thread_id: thread.id,
    after: first.cursor,
    snapshot: first.snapshot,
  });
  assert.deepEqual(remaining.items, []);
  const recent = await reviewer("messages.recent", {
    thread_id: thread.id,
    limit: 1,
  });
  assert.equal(recent.items[0].id, yes.id);
  const previous = await reviewer("messages.recent", {
    thread_id: thread.id,
    before: recent.cursor,
    snapshot: recent.snapshot,
  });
  assert.equal(previous.items[0].id, proposal.id);
  assert.equal(
    (await api("messages.list", { thread_id: thread.id, after: first.cursor }))
      .items[0].reply_to,
    proposal.id,
  );
  const feed = await reviewer("changes", { after: first.snapshot, limit: 1 });
  assert.equal(feed.items[0].kind, "message.posted");
  assert.equal(feed.has_more, true);
  const next = await reviewer("changes", { after: feed.cursor });
  assert.equal(next.items[0].kind, "request.created");
  await api("threads.seen", { thread_id: thread.id, cursor: proposal.cursor });
  assert.equal(
    (await api("threads.get", { thread_id: thread.id })).thread.unread,
    true,
  );
  await api("threads.seen", { thread_id: thread.id, cursor: yes.cursor });
  await api("threads.seen", { thread_id: thread.id, cursor: proposal.cursor });
  assert.equal(
    (await api("threads.get", { thread_id: thread.id })).thread.unread,
    false,
  );
});

test("independent clients resume the feed and recover receipts after SQLite reopens", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "commentry-v2-"));
  const { api, member, reopen, resumeOwner } = await fixture(
    t,
    join(directory, "app.sqlite"),
  );
  t.after(() => rmSync(directory, { recursive: true, force: true }));

  const reviewer = (await member("Reviewer", "person")).api;
  const thread = await api("threads.create", { title: "Restart check" });
  const snapshot = await reviewer("messages.recent", { thread_id: thread.id });
  const input = {
    thread_id: thread.id,
    body: "Saved once",
    key: "reopen-write",
  };
  const posted = await api("messages.post", input);

  await reopen();

  assert.deepEqual(await resumeOwner()("messages.post", input), posted);
  const changes = await reviewer("changes", { after: snapshot.snapshot });
  assert.deepEqual(
    changes.items.map((event: { kind: string; record_id: string }) => [
      event.kind,
      event.record_id,
    ]),
    [["message.posted", posted.id]],
  );
  const saved = await reviewer("messages.recent", { thread_id: thread.id });
  assert.deepEqual(
    saved.items.map((message: { body: string }) => message.body),
    ["Saved once"],
  );
  assert.equal(
    (await reviewer("threads.get", { thread_id: thread.id })).thread.unread,
    true,
  );
});

test("empty claim receipts expire while successful claims remain replayable", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const { api, db } = await fixture(t);
  const input = { key: "transport-retry" };
  const empty = await api("requests.claim", input);
  assert.equal(empty.attempt, null);
  const { id: thread_id } = await api("threads.create", { title: "Poll test" });
  const request = await api("requests.create", {
    thread_id,
    instructions: "Review",
  });
  assert.deepEqual(await api("requests.claim", input), empty);
  await assert.rejects(
    api("requests.claim", { ...input, request_id: request.id }),
    /different input/,
  );
  t.mock.timers.tick(60_000);
  const claimed = await api("requests.claim", input);
  assert.equal(claimed.attempt.request_id, request.id);
  assert.equal(
    db.sql.exec("SELECT count(*) AS n FROM v2_empty_claim_receipts").one().n,
    0,
  );
  t.mock.timers.tick(60_000);
  assert.deepEqual(await api("requests.claim", input), claimed);
});

test("upgrading v2 moves only old empty claim receipts to expiring storage", async (t) => {
  const db = database();
  t.after(() => db.close());
  const accounts = { app: {}, user: { commentryIdentity: [] } };
  const migrate = { operation: "migrate" };
  await invoke(
    db.storage,
    accounts,
    migrate,
    files.filter((file) => file.path < "migrations/0005"),
  );
  db.sql.exec("INSERT INTO v2_workspaces (id,name) VALUES ('w','Workspace')");
  db.sql.exec(
    "INSERT INTO v2_members (workspace_id,id,fingerprint,name,kind,role) VALUES ('w','a','f','Owner','person','owner')",
  );
  const receipt =
    "INSERT INTO v2_receipts (workspace_id,actor_id,key,input_hash,result) VALUES ('w','a',?,'hash',?)";
  db.sql.exec(receipt, "empty", JSON.stringify({ attempt: null, cursor: 1 }));
  db.sql.exec(
    receipt,
    "claimed",
    JSON.stringify({ attempt: { id: "attempt" }, cursor: 2 }),
  );
  await invoke(db.storage, accounts, migrate);
  assert.equal(
    db.sql.exec("SELECT key FROM v2_empty_claim_receipts").one().key,
    "empty",
  );
  assert.equal(db.sql.exec("SELECT key FROM v2_receipts").one().key, "claimed");
  assert.equal(
    typeof db.sql.exec("SELECT expires_at FROM v2_receipts").one().expires_at,
    "number",
  );
});

test("write receipts replay within 30 days and are pruned after expiry", async (t) => {
  t.mock.timers.enable({
    apis: ["Date"],
    now: new Date("2026-01-01T00:00:00Z"),
  });
  const { api, db } = await fixture(t);
  const first = await api("projects.create", {
    key: "project-write",
    name: "Retention",
  });
  t.mock.timers.tick(29 * 24 * 60 * 60 * 1000);
  assert.deepEqual(
    await api("projects.create", { key: "project-write", name: "Retention" }),
    first,
  );
  t.mock.timers.tick(24 * 60 * 60 * 1000);
  const second = await api("projects.create", {
    key: "project-write",
    name: "Retention",
  });
  assert.notEqual(second.id, first.id);
  const count = db.sql
    .exec("SELECT count(*) AS n FROM v2_receipts WHERE key='project-write'")
    .one().n;
  assert.equal(count, 1);
});

test("drafts stay editable until send and manual unread is independent of the frozen request", async (t) => {
  const { api, member, resumeOwner } = await fixture(t);
  const { api: peer } = await member("Reviewer", "person", "reader");
  const artifact = await api("artifacts.save", {
    name: "example.lua",
    path: "example.lua",
    first_line: 30,
    media_type: "text/plain",
    encoding: "text",
    data: "before\nα test\nafter\n",
    capture: {
      origin: "diffview:left",
      filetype: "lua",
      git: { blob: "original" },
    },
  });
  const evidence = await api("anchors.create", {
    version_id: artifact.id,
    start: 7,
    end: 14,
  });
  const { id: thread_id } = await api("threads.create", {
    title: "Initial draft",
    pending: true,
    anchors: [evidence.id],
    message: { body: "Initial draft" },
  });
  const original = (await api("messages.list", { thread_id })).items[0];
  assert.equal(
    (await resumeOwner()("threads.get", { thread_id })).thread.pending,
    true,
  );
  const edited = await api("threads.edit_draft", {
    thread_id,
    expected_revision: original.revision_id,
    title: "Reproduce the error",
    body: "Reproduce the error",
  });
  await assert.rejects(
    api("threads.discard_draft", {
      thread_id,
      expected_revision: original.revision_id,
    }),
    /revision has changed/,
  );
  await assert.rejects(
    api("requests.create", {
      thread_id,
      instructions: "Reproduce the error",
      trigger_revision_id: original.revision_id,
    }),
    /revision has changed/,
  );
  assert.equal((await api("threads.get", { thread_id })).thread.pending, true);
  const request = await api("requests.send", { thread_id });
  assert.equal(request.skipped, false);
  assert.deepEqual(
    await resumeOwner()("requests.send", { thread_id, key: "repeat-send" }),
    {
      ...request,
      skipped: true,
    },
  );
  assert.deepEqual(
    (await api("requests.get", { request_id: request.id })).anchors,
    [evidence.id],
  );
  const { thread: queued } = await api("threads.get", { thread_id });
  assert.equal(queued.pending, false);
  assert.equal(queued.unsent, false);
  assert.equal(queued.delivery, "queued");
  await assert.rejects(
    api("threads.discard_draft", {
      thread_id,
      expected_revision: edited.revision_id,
    }),
    /unsent draft/,
  );
  const { attempt } = await api("requests.claim", { request_id: request.id });
  await api("requests.acknowledge", { attempt_id: attempt.id });
  assert.equal(
    (await api("threads.get", { thread_id })).thread.delivery,
    "awaiting_answer",
  );
  const answer = await api("requests.finish", {
    attempt_id: attempt.id,
    body: "Reproduced.",
  });
  const { thread: answered } = await api("threads.get", { thread_id });
  assert.equal(
    answered.unread,
    true,
    "the same Executor sign-in can deliver an agent answer",
  );
  assert.equal(answered.resolved, false);
  assert.equal(answered.delivery, null);
  assert.equal(
    answered.unsent,
    false,
    "an agent's answer is not the next human instruction",
  );
  assert.equal(
    (await api("messages.get", { message_id: answer.id })).agent,
    "Agent",
  );
  await api("threads.seen", { thread_id, cursor: answered.last_change });
  await api("threads.unread", { thread_id });
  await api("threads.seen", { thread_id, cursor: answered.last_change });
  const { thread: marked } = await api("threads.get", { thread_id });
  assert.equal(
    marked.unread,
    true,
    "an older snapshot cannot consume explicit unread",
  );
  await peer("threads.seen", { thread_id, cursor: marked.last_change });
  assert.equal((await peer("threads.get", { thread_id })).thread.unread, false);
  assert.equal((await api("threads.get", { thread_id })).thread.unread, true);
  await api("threads.seen", { thread_id, cursor: marked.last_change });
  assert.equal((await api("threads.get", { thread_id })).thread.unread, false);
  assert.equal(
    (await api("requests.history", { thread_id, request_id: request.id }))
      .items[0].body,
    "Reproduce the error",
  );
  assert.equal(
    (await api("artifacts.version", { version_id: artifact.id })).capture.git
      .blob,
    "original",
  );
});

test("discarding a draft hides the thread without discarding immutable evidence", async (t) => {
  const { api } = await fixture(t);
  const { id: thread_id } = await api("threads.create", {
    pending: true,
    title: "Draft",
    message: { body: "Draft" },
  });
  const {
    items: [message],
  } = await api("messages.list", { thread_id });
  await api("threads.discard_draft", {
    thread_id,
    expected_revision: message.revision_id,
  });
  assert.deepEqual((await api("threads.list")).items, []);
  await assert.rejects(api("threads.get", { thread_id }), /unknown threads/);
  assert.equal(
    (await api("messages.revision", { revision_id: message.revision_id })).body,
    "Draft",
  );
});

test("reassigning a steer request keeps the mode until explicitly changed", async (t) => {
  const { api, member } = await fixture(t);
  const pi = (await member("Pi")).api;
  const { id: thread_id } = await api("threads.create", {
    title: "Agent handoff",
  });
  const old = await pi("sessions.register", {
    runtime: "pi",
    host: "mac",
    external_id: "old",
  });
  const next = await pi("sessions.register", {
    runtime: "pi",
    host: "phone",
    external_id: "new",
  });
  const request = await api("requests.create", {
    thread_id,
    instructions: "Continue the discussion",
    mode: "steer",
    recipient_session_id: old.id,
  });
  const reassigned = await api("requests.assign", {
    request_id: request.id,
    expected_route: request.cursor,
    recipient_session_id: next.id,
  });
  assert.equal(
    (await pi("requests.get", { request_id: request.id })).mode,
    "steer",
  );
  await api("requests.assign", {
    request_id: request.id,
    expected_route: reassigned.cursor,
    mode: "queue",
  });
  assert.equal(
    (await pi("requests.get", { request_id: request.id })).mode,
    "queue",
  );
});

test("two agents can work in one discussion and a superseded attempt cannot settle it", async (t) => {
  const { api, member } = await fixture(t);
  const pi = (await member("Pi")).api;
  const codex = (await member("Codex")).api;
  const { id: thread_id } = await api("threads.create", { title: "Migration" });
  const { id: branch } = await api("threads.create", {
    title: "Backfill",
    origin: { thread_id },
  });
  const piSession = await pi("sessions.register", {
    runtime: "pi",
    host: "mac",
    external_id: "pi-conversation",
  });
  const codexSession = await codex("sessions.register", {
    runtime: "codex",
    host: "remote",
    external_id: "codex-conversation",
  });
  await api("sessions.bind", {
    thread_id,
    session_id: piSession.id,
    present: true,
  });
  await api("sessions.bind", {
    thread_id: branch,
    session_id: piSession.id,
    present: true,
  });
  await api("sessions.bind", {
    thread_id,
    session_id: codexSession.id,
    present: true,
  });
  assert.equal((await pi("sessions.list", { thread_id })).items.length, 2);
  assert.equal(
    (await pi("sessions.list", { thread_id: branch })).items[0].id,
    piSession.id,
  );
  const fix = await api("requests.create", {
    thread_id,
    instructions: "Fix",
    recipient_session_id: piSession.id,
    mode: "steer",
  });
  const review = await api("requests.create", {
    thread_id,
    instructions: "Review",
    recipient_session_id: codexSession.id,
  });
  assert.equal(
    (
      await pi("requests.claim", {
        session_id: piSession.id,
        request_id: review.id,
      })
    ).attempt,
    null,
  );
  const [a, b] = await Promise.all([
    pi("requests.claim", { session_id: piSession.id, request_id: fix.id }),
    pi("requests.claim", { session_id: piSession.id, request_id: fix.id }),
  ]);
  const original = (a.attempt ?? b.attempt).id;
  assert.equal([a, b].filter((x) => x.attempt).length, 1);
  await pi("requests.acknowledge", { attempt_id: original });
  assert.ok(
    (await api("requests.get", { request_id: fix.id })).attempt.received_at,
  );
  await pi("requests.renew", { attempt_id: original, lease_ms: 300000 });
  await pi("requests.release", { attempt_id: original });
  const { attempt: replacement, cursor: claimCursor } = await pi(
    "requests.claim",
    {
      session_id: piSession.id,
      request_id: fix.id,
    },
  );
  assert.equal(replacement.generation, 2);
  await assert.rejects(
    pi("requests.finish", { attempt_id: original, body: "stale" }),
    /claim lost/,
  );
  await assert.rejects(
    codex("requests.finish", {
      attempt_id: replacement.id,
      body: "wrong agent",
    }),
    /claim lost/,
  );
  const finish = {
    key: "pi-finish",
    attempt_id: replacement.id,
    body: "Fix applied",
  };
  const answer = await pi("requests.finish", finish);
  assert.deepEqual(await pi("requests.finish", finish), answer);
  assert.equal(
    (await api("requests.get", { request_id: fix.id })).result_message_id,
    answer.id,
  );
  assert.equal(
    (await api("requests.get", { request_id: review.id })).state,
    "open",
  );
  assert.equal(
    (await api("threads.get", { thread_id })).thread.resolved,
    false,
  );
  assert.equal((await api("messages.list", { thread_id })).items.length, 1);
  const { items: finished } = await api("changes", { after: claimCursor });
  assert.ok(
    finished.some(
      (event) =>
        event.kind === "attempt.finished" &&
        event.record_id === replacement.id &&
        event.request_id === fix.id,
    ),
  );

  const claimedReview = await codex("requests.claim", {
    session_id: codexSession.id,
    request_id: review.id,
  });
  await api("requests.cancel", { request_id: review.id });
  const { items: canceled } = await api("changes", {
    after: claimedReview.cursor,
  });
  assert.ok(
    canceled.some(
      (event) =>
        event.kind === "attempt.canceled" &&
        event.record_id === claimedReview.attempt.id &&
        event.request_id === review.id,
    ),
  );
});

test("late requests page the submitted revisions of a long conversation", async (t) => {
  const { api } = await fixture(t);
  const { id: thread_id } = await api("threads.create", {
    title: "Long discussion",
  });
  const expected = Array.from({ length: 41 }, (_, index) =>
    `Original ${index}`.padEnd(4000, "q"),
  );
  let first;
  for (const body of expected) {
    const item = await api("messages.post", { thread_id, body });
    first ??= item;
  }
  const request = await api("requests.create", {
    thread_id,
    instructions: "Answer the question",
  });
  await api("messages.revise", {
    message_id: first.id,
    expected_revision: first.revision_id,
    body: "Edited later",
  });
  await api("messages.post", { thread_id, body: "Posted after the request" });
  assert.equal(
    (await api("messages.list", { thread_id, limit: 1 })).items[0].body,
    "Edited later",
  );
  const submitted: string[] = [];
  let after = 0;
  for (let page = 0; page < 4; page++) {
    const result = await api("requests.history", {
      request_id: request.id,
      thread_id,
      after,
      limit: 11,
    });
    submitted.push(
      ...result.items.map((message: Input) => message.body as string),
    );
    assert.equal(result.has_more, page < 3);
    after = result.cursor;
  }
  assert.deepEqual(submitted, expected);
  assert.ok(
    JSON.stringify(await api("threads.list")).length < 500,
    "catalog should not hydrate history",
  );
});

test("thread summaries report lease deadlines and retry cannot revoke a live lease", async (t) => {
  t.mock.timers.enable({
    apis: ["Date"],
    now: new Date("2026-01-01T00:00:00Z"),
  });
  const { api } = await fixture(t);
  const { id: thread_id } = await api("threads.create", {
    title: "Keep the original assignment",
    message: { body: "Original instructions" },
  });
  const request = await api("requests.send", { thread_id });
  const { attempt, cursor } = await api("requests.claim", {
    request_id: request.id,
    lease_ms: 1000,
  });
  const summary = (await api("threads.list")).items[0];
  assert.equal(summary.delivery, "not_fetched");
  assert.equal(summary.delivery_attempt_id, attempt.id);
  assert.equal(summary.delivery_expires_in_ms, 1000);
  const retry = {
    request_id: request.id,
    expected_route: request.cursor,
    expected_attempt: attempt.id,
    expired_only: true,
  };
  await assert.rejects(
    api("requests.assign", retry),
    /delivery has not expired/,
  );
  t.mock.timers.tick(1000);
  assert.deepEqual((await api("changes", { after: cursor })).items, []);
  const { thread } = await api("threads.get", { thread_id });
  assert.equal(thread.delivery, "needs_attention");
  assert.equal(thread.delivery_attempt_id, attempt.id);
  assert.equal(thread.delivery_expires_in_ms, null);

  await api("requests.assign", retry);
  const { attempt: next } = await api("requests.claim", {
    request_id: request.id,
  });
  assert.equal(next.generation, 2);
  assert.notEqual(next.id, attempt.id);
  const { items } = await api("requests.attempts", { request_id: request.id });
  assert.deepEqual(
    items.map(({ status }) => status),
    ["expired", "active"],
  );
  assert.equal((await api("requests.list", { thread_id })).items.length, 1);
  assert.equal(
    (await api("requests.history", { thread_id, request_id: request.id }))
      .items[0].body,
    "Original instructions",
  );
});

test("a workspace summary exposes the viewer's active attempt before another author's", async (t) => {
  const { api, member } = await fixture(t);
  const other = (await member("Other", "person")).api;
  const thread = await api("threads.create", { title: "Shared thread" });
  const foreign = await other("requests.create", {
    thread_id: thread.id,
    instructions: "Other work",
  });
  const first = await other("requests.claim", {
    request_id: foreign.id,
    lease_ms: 1000,
  });
  const own = await api("requests.create", {
    thread_id: thread.id,
    instructions: "My work",
  });
  const second = await api("requests.claim", {
    request_id: own.id,
    lease_ms: 3600000,
  });
  assert.equal(
    (await api("threads.get", { thread_id: thread.id })).thread
      .delivery_attempt_id,
    second.attempt.id,
  );
  assert.equal(
    (await other("threads.get", { thread_id: thread.id })).thread
      .delivery_attempt_id,
    first.attempt.id,
  );
});

test("a recovery claim is pinned to the assigned route even if a later route targets the same session", async (t) => {
  const { api } = await fixture(t);
  const { id: project_id } = await api("projects.create", { name: "Project" });
  const { id: session_id } = await api("sessions.register", {
    runtime: "pi",
    host: "local",
    external_id: "agent",
  });
  const thread = await api("threads.create", { project_id, title: "Task" });
  const request = await api("requests.create", {
    thread_id: thread.id,
    instructions: "Work",
  });
  const assign = (expected_route: number) =>
    api("requests.assign", {
      request_id: request.id,
      expected_route,
      recipient_session_id: session_id,
    });
  const approved = await assign(request.cursor);
  const replacement = await assign(approved.cursor);
  const claim = (expected_route: number) =>
    api("requests.claim_batch", {
      project_id,
      request_ids: [request.id],
      session_id,
      mode: "queue",
      exact_session: true,
      expected_route,
    });
  assert.equal((await claim(approved.cursor)).items[0].attempt_id, null);
  assert.ok((await claim(replacement.cursor)).items[0].attempt_id);
});

test("an older queued request does not hide a later active lease on the same thread", async (t) => {
  const { api } = await fixture(t);
  const thread = await api("threads.create", { title: "Two jobs" });
  await api("requests.create", {
    thread_id: thread.id,
    instructions: "Queued first",
  });
  const later = await api("requests.create", {
    thread_id: thread.id,
    instructions: "Claimed second",
  });
  const { attempt } = await api("requests.claim", {
    request_id: later.id,
    lease_ms: 1000,
  });
  const read = async () =>
    (await api("threads.get", { thread_id: thread.id })).thread;
  const active = await read();
  assert.equal(active.delivery_attempt_id, attempt.id);
  assert.equal(active.delivery, "not_fetched");
  assert.ok(active.delivery_expires_in_ms > 0);
  t.mock.method(Date, "now", () => attempt.expires_at + 1);
  const expired = await read();
  assert.equal(expired.delivery, "needs_attention");
  assert.equal(expired.delivery_attempt_id, attempt.id);
});

test("leases expire and a handoff preserves frozen context while revoking the observed attempt", async (t) => {
  t.mock.timers.enable({
    apis: ["Date"],
    now: new Date("2026-01-01T00:00:00Z"),
  });
  const { api, member } = await fixture(t);
  const first = await member("First");
  const second = await member("Second");
  const { id: thread_id } = await api("threads.create", {
    title: "Review",
    message: { body: "Original evidence" },
  });
  const request = await api("requests.create", {
    thread_id,
    instructions: "Review this",
    recipient_actor_id: first.actor,
  });
  const { attempt: expired, cursor: firstClaimCursor } = await first.api(
    "requests.claim",
    {
      request_id: request.id,
      lease_ms: 1000,
    },
  );
  t.mock.timers.tick(1000);
  await assert.rejects(
    first.api("requests.acknowledge", { attempt_id: expired.id }),
    /claim lost/,
  );
  const active = (await first.api("requests.claim", { request_id: request.id }))
    .attempt;
  const { items: reclaimed } = await api("changes", {
    after: firstClaimCursor,
  });
  assert.deepEqual(
    reclaimed.map(({ kind, record_id, request_id }) => [
      kind,
      record_id,
      request_id,
    ]),
    [
      ["attempt.expired", expired.id, request.id],
      ["attempt.claimed", active.id, request.id],
    ],
  );
  const handoff = {
    request_id: request.id,
    expected_route: request.cursor,
    recipient_actor_id: second.actor,
  };
  await assert.rejects(
    api("requests.assign", { ...handoff, expected_attempt: expired.id }),
    /attempt has changed/,
  );
  await api("requests.assign", { ...handoff, expected_attempt: active.id });
  await assert.rejects(
    first.api("requests.finish", {
      attempt_id: active.id,
      body: "late answer",
    }),
    /claim lost/,
  );
  const next = (await second.api("requests.claim", { request_id: request.id }))
    .attempt;
  assert.equal(next.generation, 3);
  const { items } = await second.api("requests.attempts", {
    request_id: request.id,
  });
  assert.deepEqual(
    items.map((attempt) => attempt.status),
    ["expired", "canceled", "active"],
  );
  assert.equal(
    (
      await second.api("requests.history", {
        request_id: request.id,
        thread_id,
      })
    ).items[0].body,
    "Original evidence",
  );
});
