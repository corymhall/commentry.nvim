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
  let db = database(filename, false);
  let appFiles = files;
  t.after(() => db.close());
  const empty = { app: {}, user: { commentryIdentity: [] } };
  const legacy = (tool: string, input: Input = {}) =>
    invoke(db.storage, empty, { operation: "call", tool, input });

  const before = files.slice(0, 3);
  await invoke(db.storage, empty, { operation: "migrate" }, before);
  const legacyThread = await invoke(
    db.storage,
    empty,
    {
      operation: "call",
      tool: "create",
      input: { project: "/legacy", body: "old inbox" },
    },
    before,
  );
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
    legacy,
    legacyThread,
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
      db = database(filename, false);
      await invoke(db.storage, empty, { operation: "migrate" });
    },
  };
}

test("the migrated app publishes separate v2 routes and accepts v1 callers without an identity link", async (t) => {
  const { legacy, legacyThread, client, owner, api, workspace, actor_id } =
    await fixture(t);
  assert.equal(
    (await legacy("read", { thread: legacyThread })).messages[0].body,
    "old inbox",
  );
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
  const db = database(":memory:", false);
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
});

test("drafts stay editable until send and manual unread is independent of the frozen request", async (t) => {
  const { api, member, legacy, legacyThread, resumeOwner } = await fixture(t);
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
  assert.equal(
    (await legacy("read", { thread: legacyThread })).messages[0].body,
    "old inbox",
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

test("requests pin a long history by position without growing a thread row", async (t) => {
  const { db, api } = await fixture(t);
  const { id: thread_id } = await api("threads.create", {
    title: "Long discussion",
  });
  for (let turn = 0; turn < 21; turn++) {
    await api("messages.post", {
      thread_id,
      body: String(turn).padEnd(4000, "q"),
    });
    await api("requests.create", {
      thread_id,
      instructions: "Answer the question",
    });
    await api("messages.post", {
      thread_id,
      body: String(turn).padEnd(4000, "a"),
    });
  }
  const count = (table: string) =>
    db.sql.exec<{ n: number }>(`SELECT count(*) AS n FROM v2_${table}`).one().n;
  assert.equal(count("threads"), 1);
  assert.equal(count("message_revisions"), 42);
  assert.equal(count("request_history"), 21);
  assert.equal(
    db.sql
      .exec<{ n: number }>(
        "SELECT sum(length(body)) AS n FROM v2_message_revisions",
      )
      .one().n,
    168000,
  );
  const list = await api("threads.list");
  assert.ok(JSON.stringify(list).length < 500);
  const requests = await api("requests.list", { thread_id, limit: 25 });
  const old = await api("requests.history", {
    request_id: requests.items[0].id,
    thread_id,
  });
  assert.equal(old.items.length, 1);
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
