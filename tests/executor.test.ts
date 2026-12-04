import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAppHandler, hostContext } from "apps/host";
import app from "../integrations/executor/index.ts";
import { database } from "./executor_sql.ts";

const migrationsDir = new URL(
  "../integrations/executor/migrations/",
  import.meta.url,
);

function loadMigrations(filter?: (name: string) => boolean) {
  return readdirSync(migrationsDir)
    .filter((name) => name.endsWith(".sql") && (!filter || filter(name)))
    .sort()
    .map((name) => ({
      path: "migrations/" + name,
      content: readFileSync(new URL(name, migrationsDir), "utf8"),
    }));
}

async function setupHarness() {
  const db = database();
  db.sql.exec("PRAGMA foreign_keys=ON");
  const files = loadMigrations();
  const dispatch = createAppHandler(app);
  async function invoke(input: unknown) {
    const response = await dispatch(
      new Request("https://executor.invalid/", {
        method: "POST",
        body: JSON.stringify(input),
      }),
      { ...hostContext({ app: {}, user: {} }), storage: db.storage, files },
    );
    const body = await response.json();
    if (!response.ok || !body.ok) {
      throw new Error(body.error?.message || JSON.stringify(body));
    }
    return body.value;
  }
  await invoke({ operation: "migrate" });
  const call = (tool: string, input: Record<string, unknown> = {}) =>
    invoke({ operation: "call", tool, input });
  return { db, invoke, call, close: () => db.close() };
}

const checkoutA1 = {
  repo_key: "repo-alpha-hash",
  worktree_key: "wt-alpha-main",
  name: "alpha",
  worktree_name: "main",
};
const checkoutA2 = {
  repo_key: "repo-alpha-hash",
  worktree_key: "wt-alpha-feat",
  name: "alpha",
  worktree_name: "feat",
};
const checkoutB1 = {
  repo_key: "repo-beta-hash",
  worktree_key: "wt-beta-main",
  name: "beta",
};

test("migration 0012 drops all v2 tables with populated rows and creates 9 STRICT tables", () => {
  const db = database();
  try {
    db.sql.exec("PRAGMA foreign_keys=ON");
    for (const file of loadMigrations((n) => n < "0012_")) {
      db.sql.exec(file.content);
    }
    db.sql.exec("INSERT INTO v2_workspaces VALUES ('ws1','Legacy')");
    db.sql.exec(
      "INSERT INTO v2_members VALUES ('ws1','m1','fp1','Owner','person','owner',1)",
    );
    db.sql.exec("INSERT INTO v2_projects VALUES ('ws1','p1','Legacy Proj')");
    db.sql.exec("INSERT INTO v2_repo_projects VALUES ('ws1','rk1','p1')");
    db.sql.exec("INSERT INTO v2_worktrees VALUES ('ws1','p1','wt1')");
    db.sql.exec(
      "INSERT INTO v2_threads(workspace_id,id,project_id,worktree_id,actor_id,title,resolved,last_change) VALUES ('ws1','t1','p1','wt1','m1','Old',0,1)",
    );
    db.sql.exec(
      "INSERT INTO v2_changes(workspace_id,actor_id,kind,record_id,thread_id,attention,at) VALUES ('ws1','m1','thread.created','t1','t1',1,1000)",
    );
    db.sql.exec(
      "INSERT INTO v2_receipts VALUES ('ws1','m1','k1','h1','{}',9999999999999)",
    );

    for (const file of loadMigrations((n) => n >= "0012_" && n < "0014_")) {
      db.sql.exec(file.content);
    }

    const tables = db.sql
      .exec<{ name: string; sql: string }>(
        "SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_executor_%' ORDER BY name",
      )
      .toArray();
    assert.deepEqual(
      tables.map((t) => t.name),
      [
        "blobs",
        "captures",
        "changes",
        "deliveries",
        "messages",
        "projects",
        "receipts",
        "threads",
        "worktrees",
      ],
    );
    for (const table of tables) {
      assert.match(
        table.sql,
        /\bSTRICT\b/,
        `table ${table.name} must be STRICT`,
      );
      assert.ok(!table.name.startsWith("v2_"));
    }
  } finally {
    db.close();
  }
});

test("migration 0014 allows nullable project_id, adds thread_tags, and preserves populated rows", async () => {
  const db = database();
  try {
    db.sql.exec("PRAGMA foreign_keys=ON");
    const dispatch = createAppHandler(app);
    const runMigrate = async (files: ReturnType<typeof loadMigrations>) => {
      const response = await dispatch(
        new Request("https://executor.invalid/", {
          method: "POST",
          body: JSON.stringify({ operation: "migrate" }),
        }),
        {
          ...hostContext({ app: {}, user: {} }),
          storage: db.storage,
          files,
        },
      );
      const body = await response.json();
      assert.equal(response.ok, true);
      assert.equal(body.ok, true, JSON.stringify(body));
    };

    await runMigrate(loadMigrations((n) => n < "0014_"));
    db.sql.exec("INSERT INTO projects VALUES ('p1','rk1','alpha',100)");
    db.sql.exec("INSERT INTO worktrees VALUES ('w1','p1','wk1','main',100)");
    db.sql.exec(
      "INSERT INTO threads VALUES ('t1','p1','w1','Root','open','human',NULL,0,0,5,5,NULL,100)",
    );
    db.sql.exec(
      "INSERT INTO threads VALUES ('t2','p1','w1','Child','open','human',NULL,0,0,6,6,'t1',101)",
    );
    db.sql.exec(
      "INSERT INTO messages VALUES ('m1','t1',1,'human',NULL,'hi',NULL,NULL,100,NULL)",
    );
    db.sql.exec(
      "INSERT INTO messages VALUES ('m2','t1',2,'agent','pi','yo','m1','d1',101,NULL)",
    );
    db.sql.exec("INSERT INTO blobs VALUES ('dig1','text','hello')");
    db.sql.exec(
      "INSERT INTO captures VALUES ('c1','t1','text','lbl','text/plain','dig1',NULL,NULL,NULL,NULL,NULL,3,100)",
    );
    db.sql.exec(
      "INSERT INTO deliveries VALUES ('d1','t1','m1','hi','queue','completed',1,'s1','m2',2,4,2)",
    );
    db.sql.exec(
      "INSERT INTO changes(seq,project_id,worktree_id,thread_id,kind,record_id,at) VALUES (10,'p1','w1','t1','thread.created','t1',100)",
    );

    await runMigrate(loadMigrations());

    assert.deepEqual(db.sql.exec("PRAGMA foreign_key_check").toArray(), []);
    assert.deepEqual(
      db.sql
        .exec(
          "SELECT name FROM sqlite_master WHERE type='table' AND sql LIKE '%_new%'",
        )
        .toArray(),
      [],
    );

    const tables = db.sql
      .exec<{ name: string; sql: string }>(
        "SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_executor_%' ORDER BY name",
      )
      .toArray();
    assert.deepEqual(
      tables.map((t) => t.name),
      [
        "blobs",
        "captures",
        "changes",
        "deliveries",
        "messages",
        "projects",
        "receipts",
        "thread_tags",
        "threads",
        "worktrees",
      ],
    );
    for (const table of tables) {
      assert.match(table.sql, /\bSTRICT\b/);
    }

    const child = db.sql
      .exec<{ origin_thread_id: string }>(
        "SELECT origin_thread_id FROM threads WHERE id='t2'",
      )
      .one();
    assert.equal(child.origin_thread_id, "t1");
    const reply = db.sql
      .exec<{ reply_to_id: string }>(
        "SELECT reply_to_id FROM messages WHERE id='m2'",
      )
      .one();
    assert.equal(reply.reply_to_id, "m1");
    const seqRow = db.sql
      .exec<{ seq: number }>(
        "SELECT seq FROM sqlite_sequence WHERE name='changes'",
      )
      .one();
    assert.equal(seqRow.seq, 10);

    // Global thread (project_id NULL) succeeds; (NULL, worktree_id) violates CHECK.
    db.sql.exec(
      "INSERT INTO threads(id,project_id,worktree_id,title,status,author_kind,created_at) VALUES ('tg',NULL,NULL,'Global','open','human',200)",
    );
    db.sql.exec("INSERT INTO thread_tags VALUES ('tg','ideas')");
    assert.throws(() => {
      db.sql.exec(
        "INSERT INTO threads(id,project_id,worktree_id,title,status,author_kind,created_at) VALUES ('bad',NULL,'w1','Bad','open','human',200)",
      );
    });
  } finally {
    db.close();
  }
});

test("app exposes single-owner requirements and exact 17 unversioned tools", async () => {
  const h = await setupHarness();
  try {
    const reqs = await h.invoke({ operation: "requirements" });
    assert.deepEqual(reqs.accounts?.user ?? {}, {});
    const catalog = await h.invoke({ operation: "inspect" });
    const tools = catalog.tools as {
      name: string;
      outputSchema?: {
        type?: string;
        properties?: Record<string, Record<string, unknown>>;
        required?: string[];
        additionalProperties?: boolean;
      };
    }[];
    const names = tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      "deliveries.ack",
      "deliveries.cancel",
      "deliveries.deliver_queued",
      "deliveries.finish",
      "deliveries.get",
      "deliveries.send",
      "inbox.changes",
      "inbox.locations",
      "inbox.sync",
      "inbox.thread",
      "threads.create",
      "threads.discard_draft",
      "threads.edit_draft",
      "threads.organize",
      "threads.read_state",
      "threads.reply",
      "threads.resolve",
    ]);
    assert.ok(names.every((n) => !n.includes("v2")));

    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    for (const tool of tools) {
      assert.ok(
        tool.outputSchema,
        `${tool.name} must advertise an explicit outputSchema`,
      );
      assert.equal(tool.outputSchema.type, "object", tool.name);
      assert.equal(tool.outputSchema.additionalProperties, false, tool.name);
      const propertyEntries = Object.entries(
        tool.outputSchema.properties ?? {},
      );
      assert.ok(propertyEntries.length > 0, `${tool.name} has properties`);
      assert.ok(
        Array.isArray(tool.outputSchema.required) &&
          tool.outputSchema.required.length > 0,
        `${tool.name} has required output fields`,
      );
      for (const [propName, propSchema] of propertyEntries) {
        assert.ok(
          Object.keys(propSchema).length > 0,
          `${tool.name}.outputSchema.properties.${propName} must not be empty`,
        );
      }
    }

    assert.deepEqual(byName.get("inbox.sync")?.outputSchema?.required, [
      "unchanged",
      "cursor",
    ]);
    assert.deepEqual(byName.get("inbox.thread")?.outputSchema?.required, [
      "thread",
      "messages",
      "captures",
      "snapshot",
    ]);
    assert.deepEqual(byName.get("threads.create")?.outputSchema?.required, [
      "cursor",
    ]);
    assert.deepEqual(byName.get("threads.organize")?.outputSchema?.required, [
      "thread",
      "cursor",
    ]);
    assert.deepEqual(byName.get("deliveries.get")?.outputSchema?.required, [
      "delivery",
      "thread",
      "messages",
      "captures",
    ]);
    assert.deepEqual(byName.get("deliveries.finish")?.outputSchema?.required, [
      "delivery_id",
      "thread_id",
      "generation",
      "state",
      "message",
      "cursor",
    ]);
  } finally {
    h.close();
  }
});

test("auto-provisioned checkouts, drafts vs immutable sent messages, and batch creation", async () => {
  const h = await setupHarness();
  try {
    // Unprovisioned checkout returns clean empty sync without error.
    const emptySync = await h.call("inbox.sync", {
      repo_key: checkoutA1.repo_key,
      worktree_key: checkoutA1.worktree_key,
    });
    assert.equal(emptySync.unchanged, false);
    assert.equal(emptySync.project, null);
    assert.equal(emptySync.worktree, null);
    assert.deepEqual(emptySync.threads, []);

    // Create a draft thread with inline captures (auto-provisions project + worktree).
    const draft = await h.call("threads.create", {
      key: "create-draft-1",
      checkout: checkoutA1,
      title: "Initial draft",
      body: "Draft body",
      draft: true,
      captures: [
        {
          kind: "file",
          label: "src/app.ts:10",
          path: "src/app.ts",
          first_line: 10,
          data: "const x = 1;\n",
          start_offset: 0,
          end_offset: 5,
          provenance: { origin: "neovim", git: { exact_commit: "abc123" } },
        },
      ],
    });
    assert.equal(draft.thread.status, "draft");
    assert.equal(draft.thread.author_kind, "human");
    assert.equal(draft.thread.unread, false);
    assert.equal(draft.thread.unsent, true);
    assert.equal(draft.capture_ids.length, 1);

    // Draft cannot be replied to or resolved directly.
    await assert.rejects(
      h.call("threads.reply", {
        key: "reply-draft-fail",
        thread_id: draft.thread.id,
        body: "nope",
      }),
      /unsent draft/,
    );
    await assert.rejects(
      h.call("threads.resolve", {
        key: "resolve-draft-fail",
        thread_id: draft.thread.id,
        resolved: true,
      }),
      /unsent draft/,
    );

    // Edit draft updates title and opening body in place.
    const edited = await h.call("threads.edit_draft", {
      key: "edit-draft-1",
      thread_id: draft.thread.id,
      title: "Refined draft",
      body: "Updated draft body",
    });
    assert.equal(edited.thread.title, "Refined draft");
    assert.equal(edited.thread.last_seq, edited.cursor);
    assert.equal(edited.thread.content_seq, edited.cursor);
    const detail = await h.call("inbox.thread", {
      thread_id: draft.thread.id,
    });
    assert.equal(detail.messages.length, 1);
    assert.equal(detail.messages[0].body, "Updated draft body");
    assert.ok(detail.messages[0].edited_at !== null);

    // Create a second draft and discard it; blobs and captures stay intact in SQLite.
    const draft2 = await h.call("threads.create", {
      key: "create-draft-2",
      checkout: checkoutA1,
      title: "Disposable draft",
      body: "Discard me",
      draft: true,
      captures: [
        {
          kind: "text",
          label: "shared blob",
          data: "const x = 1;\n",
        },
      ],
    });
    assert.equal(draft2.project_id, draft.project_id);
    assert.equal(draft2.worktree_id, draft.worktree_id);
    await h.call("threads.discard_draft", {
      key: "discard-draft-2",
      thread_id: draft2.thread.id,
    });
    await assert.rejects(
      h.call("inbox.thread", { thread_id: draft2.thread.id }),
      /unknown thread/,
    );
    // Blobs deduplicated and capture row preserved after discard.
    assert.equal(
      h.db.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM blobs").one().n,
      1,
    );
    assert.equal(
      h.db.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM captures").one()
        .n,
      2,
    );

    // Sending draft promotes it to open; afterwards edit_draft and discard_draft fail.
    const sent = await h.call("deliveries.send", {
      key: "send-draft-1",
      thread_id: draft.thread.id,
      target_session: "pi:session-1",
    });
    assert.equal(sent.items.length, 1);
    assert.equal(sent.items[0].state, "sent");
    const afterSend = await h.call("inbox.thread", {
      thread_id: draft.thread.id,
    });
    assert.equal(afterSend.thread.status, "open");
    assert.equal(afterSend.thread.unsent, false);
    await assert.rejects(
      h.call("threads.edit_draft", {
        key: "edit-open-fail",
        thread_id: draft.thread.id,
        title: "Mutable?",
        body: "No",
      }),
      /only draft threads/,
    );
    await assert.rejects(
      h.call("threads.discard_draft", {
        key: "discard-open-fail",
        thread_id: draft.thread.id,
      }),
      /only draft threads/,
    );

    // Batch-create threads in one transaction with top-level checkout + per-item overrides.
    const batch = await h.call("threads.create", {
      key: "batch-publish-1",
      checkout: checkoutA2,
      agent_runtime: "codex",
      items: [
        {
          item_key: "finding-1",
          title: "Finding one",
          body: "Check null deref",
          captures: [
            {
              kind: "diff",
              label: "patch",
              path: "src/lib.ts",
              data: "@@ -1 +1 @@\n-a\n+b\n",
            },
          ],
        },
        {
          item_key: "finding-2",
          title: "Finding two",
          body: "Check race",
          origin_thread_id: draft.thread.id,
        },
      ],
    });
    assert.equal(batch.items.length, 2);
    assert.equal(batch.items[0].item_key, "finding-1");
    assert.equal(batch.items[0].project_id, draft.project_id);
    assert.notEqual(batch.items[0].worktree_id, draft.worktree_id);
    assert.equal(batch.items[0].thread.author_kind, "agent");
    assert.equal(batch.items[0].thread.author_label, "codex");
    assert.equal(batch.items[0].thread.unread, true);
    assert.equal(batch.items[0].thread.unsent, false);
    assert.equal(batch.items[1].thread.origin_thread_id, draft.thread.id);
  } finally {
    h.close();
  }
});

test("captures validation, base64 blobs, unicode offsets, and inbox.locations filtering", async () => {
  const h = await setupHarness();
  try {
    // Reject invalid relative paths and bad offsets.
    await assert.rejects(
      h.call("threads.create", {
        key: "bad-path",
        checkout: checkoutA1,
        title: "Bad path",
        captures: [
          { kind: "file", label: "x", path: "../etc/passwd", data: "hi" },
        ],
      }),
      /invalid relative capture path/,
    );
    await assert.rejects(
      h.call("threads.create", {
        key: "bad-b64",
        checkout: checkoutA1,
        title: "Bad b64",
        captures: [
          { kind: "text", label: "x", encoding: "base64", data: "not!base64" },
        ],
      }),
      /invalid base64 data/,
    );
    await assert.rejects(
      h.call("threads.create", {
        key: "bad-offset-b64",
        checkout: checkoutA1,
        title: "Bad offset",
        captures: [
          {
            kind: "text",
            label: "x",
            encoding: "base64",
            data: "aGVsbG8=",
            start_offset: 0,
            end_offset: 2,
          },
        ],
      }),
      /requires text encoding/,
    );

    // Valid Unicode code-point offsets + base64 capture + file captures across 2 paths.
    const c1 = await h.call("threads.create", {
      key: "cap-ok-1",
      checkout: checkoutA1,
      title: "Unicode & base64",
      body: "Inspect both",
      captures: [
        {
          kind: "file",
          label: "emoji line",
          path: "src/a.ts",
          first_line: 3,
          data: "😀hi",
          start_offset: 0,
          end_offset: 2,
          provenance: { origin: "neovim", filetype: "typescript" },
        },
        {
          kind: "quote",
          label: "binary note",
          encoding: "base64",
          media_type: "application/octet-stream",
          data: "aGVsbG8=",
        },
      ],
    });
    await h.call("threads.reply", {
      key: "cap-reply-1",
      thread_id: c1.thread.id,
      body: "Follow-up file",
      captures: [
        {
          kind: "diff",
          label: "diffview patch",
          path: "src/b.ts",
          data: "@@ -1 +1 @@\n-old\n+new\n",
          provenance: { origin: "diffview:patch" },
        },
      ],
    });

    const allLocs = await h.call("inbox.locations", {
      repo_key: checkoutA1.repo_key,
      worktree_key: checkoutA1.worktree_key,
    });
    // Only file-backed (non-null path) captures appear in inbox.locations.
    assert.equal(allLocs.items.length, 2);
    assert.equal(allLocs.items[0].capture.path, "src/a.ts");
    assert.equal(allLocs.items[0].capture.first_line, 3);
    assert.equal(allLocs.items[0].capture.start_offset, 0);
    assert.equal(allLocs.items[0].capture.end_offset, 2);
    assert.equal(allLocs.items[0].latest_message.body, "Follow-up file");
    assert.equal(allLocs.items[1].capture.path, "src/b.ts");
    assert.equal(allLocs.items[1].capture.media_type, "text/x-diff");

    // Filter by path and paginate.
    const onlyB = await h.call("inbox.locations", {
      project_id: c1.project_id,
      path: "src/b.ts",
    });
    assert.equal(onlyB.items.length, 1);
    assert.equal(onlyB.items[0].capture.label, "diffview patch");
    const page1 = await h.call("inbox.locations", {
      project_id: c1.project_id,
      limit: 1,
    });
    assert.equal(page1.items.length, 1);
    assert.equal(page1.has_more, true);
    const page2 = await h.call("inbox.locations", {
      project_id: c1.project_id,
      after: page1.cursor,
      limit: 1,
    });
    assert.equal(page2.items.length, 1);
    assert.equal(page2.has_more, false);
  } finally {
    h.close();
  }
});

test("agent attribution on unread, unsent, read_state, resolve, and batch send", async () => {
  const h = await setupHarness();
  try {
    const humanThread = await h.call("threads.create", {
      key: "human-1",
      checkout: checkoutA1,
      title: "Human question",
      body: "Please check this",
    });
    assert.equal(humanThread.thread.unread, false);
    assert.equal(humanThread.thread.unsent, true);

    const agentThread = await h.call("threads.create", {
      key: "agent-1",
      checkout: checkoutA1,
      agent_runtime: "pi",
      title: "Agent note",
      body: "I noticed a warning",
    });
    assert.equal(agentThread.thread.unread, true);
    assert.equal(agentThread.thread.unsent, false);

    // Batch send in worktree sends only the unsent human thread (unsent=1 filtered in SQL).
    const batchSend = await h.call("deliveries.send", {
      key: "batch-send-1",
      repo_key: checkoutA1.repo_key,
      worktree_key: checkoutA1.worktree_key,
      target_session: "pi:s1",
    });
    assert.deepEqual(
      batchSend.items.map((i: { thread_id: string }) => i.thread_id),
      [humanThread.thread.id],
    );
    assert.deepEqual(batchSend.skipped_thread_ids, []);
    // Explicit thread_ids reports unsendable (agent-only) threads in skipped_thread_ids.
    const explicitAgentSend = await h.call("deliveries.send", {
      key: "explicit-agent-send",
      thread_ids: [agentThread.thread.id],
      target_session: "pi:s1",
    });
    assert.deepEqual(explicitAgentSend.items, []);
    assert.deepEqual(explicitAgentSend.skipped_thread_ids, [
      agentThread.thread.id,
    ]);

    // Agent reply marks human thread unread without flipping unsent to true.
    const agentReply = await h.call("threads.reply", {
      key: "agent-reply-1",
      thread_id: humanThread.thread.id,
      body: "Looking into it",
      agent_runtime: "pi",
    });
    assert.equal(agentReply.thread.unread, true);
    assert.equal(agentReply.thread.unsent, false);
    assert.equal(agentReply.message.author_kind, "agent");
    assert.equal(agentReply.message.author_label, "pi");

    // Marking seen clears unread; explicit unread toggle sets it back; unread: false clears it.
    const seen = await h.call("threads.read_state", {
      key: "seen-1",
      thread_id: humanThread.thread.id,
      seen_seq: agentReply.cursor,
    });
    assert.equal(seen.thread.unread, false);
    const forced = await h.call("threads.read_state", {
      key: "unread-on",
      thread_id: humanThread.thread.id,
      unread: true,
    });
    assert.equal(forced.thread.unread, true);
    const cleared = await h.call("threads.read_state", {
      key: "unread-off",
      thread_id: humanThread.thread.id,
      unread: false,
    });
    assert.equal(cleared.thread.unread, false);

    // Human follow-up reply sets unsent = true again.
    const followUp = await h.call("threads.reply", {
      key: "human-followup",
      thread_id: humanThread.thread.id,
      body: "Also check edge case",
      reply_to_id: agentReply.message.id,
    });
    assert.equal(followUp.thread.unsent, true);
    assert.equal(followUp.message.reply_to_id, agentReply.message.id);

    // Resolve and reopen.
    const resolved = await h.call("threads.resolve", {
      key: "resolve-1",
      thread_id: humanThread.thread.id,
      resolved: true,
    });
    assert.equal(resolved.thread.status, "resolved");
    const reopened = await h.call("threads.resolve", {
      key: "reopen-1",
      thread_id: humanThread.thread.id,
      resolved: false,
    });
    assert.equal(reopened.thread.status, "open");
  } finally {
    h.close();
  }
});

test("deliveries lifecycle: queue, cancel, deliver_queued, generation fencing, overwrite-on-resend, ack, finish", async () => {
  const h = await setupHarness();
  try {
    const created = await h.call("threads.create", {
      key: "deliv-t1",
      checkout: checkoutA1,
      title: "Fix build",
      body: "Build fails on step 2",
      captures: [
        { kind: "file", label: "build.ts", path: "build.ts", data: "fail()" },
      ],
    });
    const tid = created.thread.id;

    // Steer requires target_session.
    await assert.rejects(
      h.call("deliveries.send", {
        key: "steer-no-target",
        thread_id: tid,
        mode: "steer",
      }),
      /steer mode requires target_session/,
    );

    // Send without target queues delivery (generation 1), then cancel restores unsent.
    const queued1 = await h.call("deliveries.send", {
      key: "queue-1",
      thread_id: tid,
    });
    assert.equal(queued1.items[0].state, "queued");
    assert.equal(queued1.items[0].generation, 1);
    await h.call("deliveries.cancel", {
      key: "cancel-1",
      delivery_id: queued1.items[0].delivery_id,
      queued_only: true,
    });
    const afterCancel = await h.call("inbox.thread", { thread_id: tid });
    assert.equal(afterCancel.thread.unsent, true);
    assert.equal(afterCancel.thread.delivery, null);

    // Queue again (generation 2, monotonic per thread!), then deliver_queued -> sent (generation 3).
    const queued2 = await h.call("deliveries.send", {
      key: "queue-2",
      thread_id: tid,
    });
    assert.equal(queued2.items[0].generation, 2);
    const delivered = await h.call("deliveries.deliver_queued", {
      key: "deliver-queued-1",
      repo_key: checkoutA1.repo_key,
      worktree_key: checkoutA1.worktree_key,
      target_session: "pi:session-a",
      mode: "steer",
    });
    assert.equal(delivered.items.length, 1);
    const d1 = delivered.items[0];
    assert.equal(d1.delivery_id, queued2.items[0].delivery_id);
    assert.equal(d1.state, "sent");
    assert.equal(d1.generation, 3);
    assert.equal(d1.mode, "steer");

    // queued_only cancel rejects already-sent delivery.
    await assert.rejects(
      h.call("deliveries.cancel", {
        key: "cancel-sent-queued-only",
        delivery_id: d1.delivery_id,
        queued_only: true,
      }),
      /no longer queued/,
    );

    // Agent acks generation 3 -> working.
    const acked = await h.call("deliveries.ack", {
      key: "ack-gen-3",
      delivery_id: d1.delivery_id,
      generation: 3,
    });
    assert.equal(acked.state, "working");
    assert.equal(acked.generation, 3);

    // Human replies and resends (overwrite-on-resend!) -> same delivery_id, generation 4, state sent.
    await h.call("threads.reply", {
      key: "human-add-detail",
      thread_id: tid,
      body: "Also check step 3",
    });
    const resent = await h.call("deliveries.send", {
      key: "resend-1",
      thread_id: tid,
      target_session: "pi:session-b",
      mode: "queue",
    });
    assert.equal(resent.items[0].delivery_id, d1.delivery_id);
    assert.equal(resent.items[0].generation, 4);
    assert.equal(resent.items[0].state, "sent");
    assert.equal(resent.items[0].target_session, "pi:session-b");

    // Stale agent with generation 3 is fenced on both ack and finish!
    await assert.rejects(
      h.call("deliveries.ack", {
        key: "stale-ack",
        delivery_id: d1.delivery_id,
        generation: 3,
      }),
      /stale delivery generation/,
    );
    await assert.rejects(
      h.call("deliveries.finish", {
        key: "stale-finish",
        delivery_id: d1.delivery_id,
        generation: 3,
        body: "Old answer",
      }),
      /stale delivery generation/,
    );

    // Add a later message after send to confirm deliveries.get returns pinned messages.
    const later = await h.call("threads.reply", {
      key: "later-msg",
      thread_id: tid,
      body: "After send note",
    });
    const pickup = await h.call("deliveries.get", {
      delivery_id: d1.delivery_id,
    });
    assert.equal(pickup.delivery.generation, 4);
    assert.equal(pickup.delivery.instructions, "Also check step 3");
    assert.equal(pickup.messages.length, 2);
    assert.ok(
      pickup.messages.every((m: { id: string }) => m.id !== later.message.id),
    );
    assert.equal(pickup.captures.length, 1);

    // Fresh agent acks and finishes generation 4.
    await h.call("deliveries.ack", {
      key: "ack-gen-4",
      delivery_id: d1.delivery_id,
      generation: 4,
    });
    const finished = await h.call("deliveries.finish", {
      key: "finish-gen-4",
      delivery_id: d1.delivery_id,
      generation: 4,
      body: "Fixed steps 2 and 3",
      harness: "pi",
    });
    assert.equal(finished.state, "completed");
    assert.equal(finished.message.author_kind, "agent");
    assert.equal(finished.message.author_label, "pi");
    assert.equal(finished.message.delivery_id, d1.delivery_id);

    // Thread is now unread, still open (not auto-resolved), and delivery is cleared.
    const finalThread = await h.call("inbox.thread", { thread_id: tid });
    assert.equal(finalThread.thread.status, "open");
    assert.equal(finalThread.thread.unread, true);
    assert.equal(finalThread.thread.delivery, null);
    // Double finish rejected.
    await assert.rejects(
      h.call("deliveries.finish", {
        key: "double-finish",
        delivery_id: d1.delivery_id,
        generation: 4,
        body: "Again",
      }),
      /not active/,
    );
  } finally {
    h.close();
  }
});

test("inbox.sync scopes (worktree/project/all), after short-circuit, changed_paths, prefetch, and inbox.changes", async () => {
  const h = await setupHarness();
  try {
    const tA1 = await h.call("threads.create", {
      key: "sync-a1",
      checkout: checkoutA1,
      title: "Alpha main",
      body: "One",
      captures: [
        { kind: "file", label: "a.ts", path: "src/a.ts", data: "a\n" },
      ],
    });
    const tA2 = await h.call("threads.create", {
      key: "sync-a2",
      checkout: checkoutA2,
      title: "Alpha feat",
      body: "Two",
      captures: [
        { kind: "file", label: "b.ts", path: "src/b.ts", data: "b\n" },
      ],
    });
    const tB1 = await h.call("threads.create", {
      key: "sync-b1",
      checkout: checkoutB1,
      title: "Beta main",
      body: "Three",
      captures: [
        { kind: "file", label: "c.ts", path: "src/c.ts", data: "c\n" },
      ],
    });

    // Worktree scope returns only tA1.
    const wtSync = await h.call("inbox.sync", {
      repo_key: checkoutA1.repo_key,
      worktree_key: checkoutA1.worktree_key,
      thread_id: tA1.thread.id,
    });
    assert.equal(wtSync.unchanged, false);
    assert.equal(wtSync.threads.length, 1);
    assert.equal(wtSync.threads[0].id, tA1.thread.id);
    assert.equal(wtSync.thread.summary.id, tA1.thread.id);
    assert.equal(wtSync.thread.messages.length, 1);
    assert.equal(wtSync.thread.captures.length, 1);

    // Project scope returns both worktrees of alpha (tA1 + tA2).
    const projSync = await h.call("inbox.sync", {
      project_id: tA1.project_id,
    });
    assert.equal(projSync.threads.length, 2);
    assert.equal(projSync.project.id, tA1.project_id);

    // All scope returns all 3 threads and both projects.
    const allSync = await h.call("inbox.sync", { scope: "all" });
    assert.equal(allSync.threads.length, 3);
    assert.equal(allSync.projects.length, 2);

    // Quiet-poll short-circuit when unchanged globally.
    const quietGlobal = await h.call("inbox.sync", {
      repo_key: checkoutA1.repo_key,
      worktree_key: checkoutA1.worktree_key,
      after: wtSync.cursor,
    });
    assert.deepEqual(quietGlobal, { unchanged: true, cursor: wtSync.cursor });

    // Mutation in beta does NOT wake alpha worktree sync!
    const betaReply = await h.call("threads.reply", {
      key: "beta-reply",
      thread_id: tB1.thread.id,
      body: "Beta update",
    });
    const quietCrossProject = await h.call("inbox.sync", {
      repo_key: checkoutA1.repo_key,
      worktree_key: checkoutA1.worktree_key,
      after: wtSync.cursor,
    });
    assert.deepEqual(quietCrossProject, {
      unchanged: true,
      cursor: betaReply.cursor,
    });

    // Non-content change (read_state) wakes sync, but known_content_seq skips thread prefetch!
    const readUpdate = await h.call("threads.read_state", {
      key: "sync-read",
      thread_id: tA1.thread.id,
      unread: true,
    });
    const skippedPrefetch = await h.call("inbox.sync", {
      repo_key: checkoutA1.repo_key,
      worktree_key: checkoutA1.worktree_key,
      after: wtSync.cursor,
      thread_id: tA1.thread.id,
      known_content_seq: tA1.thread.content_seq,
      paths_after: wtSync.cursor,
    });
    assert.equal(skippedPrefetch.unchanged, false);
    assert.equal(skippedPrefetch.cursor, readUpdate.cursor);
    assert.equal(skippedPrefetch.thread, undefined);
    assert.deepEqual(skippedPrefetch.changed_paths, []);

    // Content change on tA1 populates changed_paths and triggers thread prefetch.
    await h.call("threads.reply", {
      key: "alpha-reply",
      thread_id: tA1.thread.id,
      body: "New content",
    });
    const withPaths = await h.call("inbox.sync", {
      project_id: tA1.project_id,
      paths_after: wtSync.cursor,
      thread_id: tA1.thread.id,
      known_content_seq: tA1.thread.content_seq,
    });
    assert.deepEqual(withPaths.changed_paths, ["src/a.ts"]);
    assert.equal(withPaths.thread.messages.length, 2);

    // Stale paths_after > current (e.g. pre-cutover cursor) falls back to 0 and returns all paths.
    const stalePaths = await h.call("inbox.sync", {
      project_id: tA1.project_id,
      paths_after: 999999,
    });
    assert.deepEqual(stalePaths.changed_paths, ["src/a.ts", "src/b.ts"]);

    // inbox.changes pages committed changes filtered by thread_id.
    const ch1 = await h.call("inbox.changes", {
      thread_id: tA1.thread.id,
      limit: 2,
    });
    assert.equal(ch1.items.length, 2);
    assert.equal(ch1.has_more, true);
    const ch2 = await h.call("inbox.changes", {
      thread_id: tA1.thread.id,
      after: ch1.cursor,
      limit: 10,
    });
    assert.ok(ch2.items.length >= 2);
    assert.equal(ch2.has_more, false);
    assert.ok(
      ch2.items.every(
        (c: { thread_id: string }) => c.thread_id === tA1.thread.id,
      ),
    );
  } finally {
    h.close();
  }
});

test("transactional idempotency receipts and 30-day TTL expiration", async () => {
  const h = await setupHarness();
  try {
    const first = await h.call("threads.create", {
      key: "idem-key-1",
      checkout: checkoutA1,
      title: "Idempotent",
      body: "Once",
    });
    // Exact replay with different key order returns identical result without duplicating rows.
    const replay = await h.call("threads.create", {
      body: "Once",
      title: "Idempotent",
      checkout: {
        name: checkoutA1.name,
        worktree_name: checkoutA1.worktree_name,
        worktree_key: checkoutA1.worktree_key,
        repo_key: checkoutA1.repo_key,
      },
      key: "idem-key-1",
    });
    assert.deepEqual(replay, first);
    assert.equal(
      h.db.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM threads").one().n,
      1,
    );

    // Same key with different payload or different operation fails.
    await assert.rejects(
      h.call("threads.create", {
        key: "idem-key-1",
        checkout: checkoutA1,
        title: "Different",
        body: "Once",
      }),
      /write key already used with different input/,
    );
    await assert.rejects(
      h.call("threads.resolve", {
        key: "idem-key-1",
        thread_id: first.thread.id,
        resolved: true,
      }),
      /write key already used with different input/,
    );

    // Receipt has ~30-day TTL.
    const receipt = h.db.sql
      .exec<{
        expires_at: number;
      }>("SELECT expires_at FROM receipts WHERE key='idem-key-1'")
      .one();
    const days = (receipt.expires_at - Date.now()) / (24 * 60 * 60 * 1000);
    assert.ok(days > 29.9 && days <= 30.1, `expected ~30 day TTL, got ${days}`);

    // Once expired, receipt is purged on next write and key can be reused.
    h.db.sql.exec(
      "UPDATE receipts SET expires_at=? WHERE key='idem-key-1'",
      Date.now() - 1000,
    );
    const reused = await h.call("threads.create", {
      key: "idem-key-1",
      checkout: checkoutA1,
      title: "After expiry",
      body: "Fresh",
    });
    assert.notEqual(reused.thread.id, first.thread.id);
    assert.equal(
      h.db.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM threads").one().n,
      2,
    );
  } finally {
    h.close();
  }
});

test("offline MCP fixture speaks unversioned tools.commentry.* paths without commentryIdentity", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "commentry-mcp-fixture-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const input = [
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "call",
        arguments: {
          calls: {
            path: "tools.commentry.threads.create",
            input: {
              key: "mcp-1",
              checkout: checkoutA1,
              title: "Via MCP fixture",
              body: "Hello MCP",
            },
          },
        },
      },
    }),
    JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "call",
        arguments: {
          calls: {
            path: "tools.commentry.inbox.sync",
            input: {
              repo_key: checkoutA1.repo_key,
              worktree_key: checkoutA1.worktree_key,
            },
          },
        },
      },
    }),
  ].join("\n");
  const proc = spawnSync(
    process.execPath,
    [
      "--disable-warning=ExperimentalWarning",
      "--import",
      "./tests/executor_loader.mjs",
      "./tests/executor_cli.ts",
      "mcp",
    ],
    {
      input: input + "\n",
      encoding: "utf8",
      env: {
        ...process.env,
        COMMENTRY_TEST_EXECUTOR: "1",
        COMMENTRY_FIXTURE_DB: join(dir, "fixture.sqlite3"),
      },
    },
  );
  assert.equal(proc.status, 0, proc.stderr);
  const replies = proc.stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(replies.length, 3);
  assert.equal(replies[1].result.structuredContent.execution.ok, true);
  assert.equal(replies[1].result.structuredContent.execution.value.ok, true);
  const created = replies[1].result.structuredContent.execution.value.value;
  assert.equal(created.thread.title, "Via MCP fixture");
  const synced = replies[2].result.structuredContent.execution.value.value;
  assert.equal(synced.unchanged, false);
  assert.equal(synced.threads.length, 1);
  assert.equal(synced.threads[0].id, created.thread.id);
});

test("deliveries.send scope batch reaches unsent thread past >25 already-sent open threads", async () => {
  const h = await setupHarness();
  try {
    // Create and send 27 open threads in checkoutA1.
    for (let i = 0; i < 27; i++) {
      const created = await h.call("threads.create", {
        key: `bulk-create-${i}`,
        checkout: checkoutA1,
        title: `Thread ${i}`,
        body: `Body ${i}`,
      });
      await h.call("deliveries.send", {
        key: `bulk-send-${i}`,
        thread_id: created.thread.id,
        target_session: "pi:bulk",
      });
    }
    // Create thread #28 (unsent human) and #29 (agent-only).
    const unsent28 = await h.call("threads.create", {
      key: "bulk-create-28",
      checkout: checkoutA1,
      title: "Thread 28 unsent",
      body: "Please pick me up",
    });
    await h.call("threads.create", {
      key: "bulk-create-29-agent",
      checkout: checkoutA1,
      agent_runtime: "pi",
      title: "Thread 29 agent",
      body: "Agent note",
    });
    const res = await h.call("deliveries.send", {
      key: "bulk-scope-send",
      repo_key: checkoutA1.repo_key,
      worktree_key: checkoutA1.worktree_key,
      target_session: "pi:bulk",
    });
    assert.deepEqual(
      res.items.map((x: { thread_id: string }) => x.thread_id),
      [unsent28.thread.id],
    );
    assert.deepEqual(res.skipped_thread_ids, []);
  } finally {
    h.close();
  }
});

test("migration 0013 backfills snapshot_seq and deliveries.get keeps pinned inputs fixed across ack, cancel, and finish", async () => {
  // Verify migration 0013 backfills snapshot_seq from updated_seq on pre-existing deliveries.
  const migratedDb = database();
  try {
    migratedDb.sql.exec("PRAGMA foreign_keys=ON");
    for (const file of loadMigrations((n) => n < "0013_")) {
      migratedDb.sql.exec(file.content);
    }
    migratedDb.sql.exec("INSERT INTO projects VALUES ('p1','rk1','Proj',1000)");
    migratedDb.sql.exec(
      "INSERT INTO worktrees VALUES ('w1','p1','wk1','main',1000)",
    );
    migratedDb.sql.exec(
      "INSERT INTO threads(id,project_id,worktree_id,title,status,author_kind,created_at) VALUES ('t1','p1','w1','Title','open','human',1000)",
    );
    migratedDb.sql.exec(
      "INSERT INTO deliveries(id,thread_id,instructions,mode,state,generation,created_seq,updated_seq) VALUES ('d1','t1','Do work','queue','sent',1,4,7)",
    );
    for (const file of loadMigrations((n) => n >= "0013_")) {
      migratedDb.sql.exec(file.content);
    }
    const backfilled = migratedDb.sql
      .exec<{ snapshot_seq: number }>(
        "SELECT snapshot_seq FROM deliveries WHERE id='d1'",
      )
      .one();
    assert.equal(backfilled.snapshot_seq, 7);
  } finally {
    migratedDb.close();
  }

  const h = await setupHarness();
  try {
    const created = await h.call("threads.create", {
      key: "snap-create",
      checkout: checkoutA1,
      title: "Pinned delivery",
      body: "Initial instructions",
      captures: [
        { kind: "file", label: "a.ts", path: "src/a.ts", data: "const a = 1;" },
      ],
    });
    const tid = created.thread.id;

    // Dispatch delivery generation 1.
    const sent = await h.call("deliveries.send", {
      key: "snap-send-1",
      thread_id: tid,
      target_session: "pi:s1",
    });
    const deliveryId = sent.items[0].delivery_id;
    const sendSeq = sent.cursor;

    // Add a later human reply and capture AFTER send.
    const laterReply = await h.call("threads.reply", {
      key: "snap-later-reply",
      thread_id: tid,
      body: "Follow-up after send",
      captures: [
        { kind: "file", label: "b.ts", path: "src/b.ts", data: "const b = 2;" },
      ],
    });

    const beforeAck = await h.call("deliveries.get", {
      delivery_id: deliveryId,
    });
    assert.equal(beforeAck.delivery.snapshot_seq, sendSeq);
    assert.equal(beforeAck.messages.length, 1);
    assert.equal(beforeAck.captures.length, 1);

    // Ack advances updated_seq, but MUST keep snapshot_seq and pinned inputs fixed!
    const acked = await h.call("deliveries.ack", {
      key: "snap-ack-1",
      delivery_id: deliveryId,
      generation: 1,
    });
    assert.ok(acked.cursor > laterReply.cursor);
    assert.equal(acked.delivery.id, deliveryId);
    assert.equal(acked.delivery.state, "working");
    assert.equal(acked.delivery.updated_seq, acked.cursor);
    assert.equal(acked.delivery.snapshot_seq, sendSeq);
    assert.equal(acked.thread.id, tid);
    assert.equal(acked.thread.delivery?.state, "working");
    assert.equal(acked.messages.length, 1);
    assert.equal(acked.captures.length, 1);
    assert.ok(
      acked.messages.every(
        (m: { id: string }) => m.id !== laterReply.message.id,
      ),
    );

    const afterAck = await h.call("deliveries.get", {
      delivery_id: deliveryId,
    });
    assert.equal(afterAck.delivery.updated_seq, acked.cursor);
    assert.equal(afterAck.delivery.snapshot_seq, sendSeq);
    assert.equal(afterAck.messages.length, 1);
    assert.equal(afterAck.captures.length, 1);
    assert.ok(
      afterAck.messages.every(
        (m: { id: string }) => m.id !== laterReply.message.id,
      ),
    );

    // Finish advances updated_seq, but MUST keep snapshot_seq fixed!
    const finished = await h.call("deliveries.finish", {
      key: "snap-finish-1",
      delivery_id: deliveryId,
      generation: 1,
      body: "Done with initial instructions",
    });
    const afterFinish = await h.call("deliveries.get", {
      delivery_id: deliveryId,
    });
    assert.equal(afterFinish.delivery.updated_seq, finished.cursor);
    assert.equal(afterFinish.delivery.snapshot_seq, sendSeq);
    assert.equal(afterFinish.messages.length, 1);
    assert.equal(afterFinish.captures.length, 1);

    // Queue a new delivery, add a reply, then deliver_queued advances snapshot_seq;
    // cancel afterwards keeps snapshot_seq fixed.
    const queued = await h.call("deliveries.send", {
      key: "snap-queue-2",
      thread_id: tid,
    });
    const delivery2Id = queued.items[0].delivery_id;
    await h.call("threads.reply", {
      key: "snap-before-deliver-queued",
      thread_id: tid,
      body: "Added while queued",
    });
    const delivered = await h.call("deliveries.deliver_queued", {
      key: "snap-deliver-queued",
      delivery_id: delivery2Id,
      target_session: "pi:s2",
    });
    const dispatch2Seq = delivered.cursor;
    await h.call("threads.reply", {
      key: "snap-after-deliver-queued",
      thread_id: tid,
      body: "Added after deliver_queued",
    });
    const canceled = await h.call("deliveries.cancel", {
      key: "snap-cancel-2",
      delivery_id: delivery2Id,
    });
    const afterCancel = await h.call("deliveries.get", {
      delivery_id: delivery2Id,
    });
    assert.equal(afterCancel.delivery.updated_seq, canceled.cursor);
    assert.equal(afterCancel.delivery.snapshot_seq, dispatch2Seq);
    assert.equal(afterCancel.messages.length, 4);
  } finally {
    h.close();
  }
});

test("inbox.thread returns snapshot-coherent content_seq and last_seq for older snapshots", async () => {
  const h = await setupHarness();
  try {
    const created = await h.call("threads.create", {
      key: "coherent-create",
      checkout: checkoutA1,
      title: "Coherent history",
      body: "Message 1",
    });
    const tid = created.thread.id;
    const seqAfterCreate = created.cursor;

    const readChange = await h.call("threads.read_state", {
      key: "coherent-unread",
      thread_id: tid,
      unread: true,
    });
    const seqAfterReadState = readChange.cursor;

    const reply2 = await h.call("threads.reply", {
      key: "coherent-reply-2",
      thread_id: tid,
      body: "Message 2",
      captures: [{ kind: "text", label: "note", data: "extra" }],
    });
    const seqAfterReply2 = reply2.cursor;

    // Older snapshot at create time returns 1 message and content_seq/last_seq from <= snapshot.
    const snap1 = await h.call("inbox.thread", {
      thread_id: tid,
      snapshot: seqAfterCreate,
    });
    assert.equal(snap1.snapshot, seqAfterCreate);
    assert.equal(snap1.messages.length, 1);
    assert.equal(snap1.captures.length, 0);
    assert.equal(snap1.thread.content_seq, seqAfterCreate);
    assert.equal(snap1.thread.last_seq, seqAfterCreate);

    // Snapshot after non-content read_state advances last_seq but keeps content_seq at Message 1.
    const snap2 = await h.call("inbox.thread", {
      thread_id: tid,
      snapshot: seqAfterReadState,
    });
    assert.equal(snap2.messages.length, 1);
    assert.equal(snap2.thread.content_seq, seqAfterCreate);
    assert.equal(snap2.thread.last_seq, seqAfterReadState);

    // Latest read returns both messages, capture, and the latest content_seq.
    const latest = await h.call("inbox.thread", { thread_id: tid });
    assert.equal(latest.messages.length, 2);
    assert.equal(latest.captures.length, 1);
    assert.equal(latest.thread.content_seq, seqAfterReply2);
    assert.equal(latest.thread.last_seq, seqAfterReply2);
  } finally {
    h.close();
  }
});

test("inbox.sync project scope returns worktree metadata when worktree_key is passed without filtering threads", async () => {
  const h = await setupHarness();
  try {
    const tA1 = await h.call("threads.create", {
      key: "proj-wt-a1",
      checkout: checkoutA1,
      title: "Alpha main thread",
      body: "In main",
    });
    const tA2 = await h.call("threads.create", {
      key: "proj-wt-a2",
      checkout: checkoutA2,
      title: "Alpha feat thread",
      body: "In feat",
    });

    // scope: "project" with repo_key + worktree_key returns both threads AND worktree metadata.
    const byRepo = await h.call("inbox.sync", {
      scope: "project",
      repo_key: checkoutA1.repo_key,
      worktree_key: checkoutA1.worktree_key,
    });
    assert.equal(byRepo.project.id, tA1.project_id);
    assert.equal(byRepo.worktree.id, tA1.worktree_id);
    assert.equal(byRepo.worktree.worktree_key, checkoutA1.worktree_key);
    assert.equal(byRepo.worktree.name, checkoutA1.worktree_name);
    assert.deepEqual(
      byRepo.threads.map((t: { id: string }) => t.id).sort(),
      [tA1.thread.id, tA2.thread.id].sort(),
    );

    // scope: "project" with project_id + worktree_key also returns worktree metadata.
    const byProjectId = await h.call("inbox.sync", {
      scope: "project",
      project_id: tA1.project_id,
      worktree_key: checkoutA2.worktree_key,
    });
    assert.equal(byProjectId.worktree.id, tA2.worktree_id);
    assert.equal(byProjectId.threads.length, 2);

    // Unknown worktree_key in an existing project returns worktree: null and still lists all project threads.
    const missingWorktree = await h.call("inbox.sync", {
      scope: "project",
      repo_key: checkoutA1.repo_key,
      worktree_key: "wt-unprovisioned",
    });
    assert.equal(missingWorktree.project.id, tA1.project_id);
    assert.equal(missingWorktree.worktree, null);
    assert.equal(missingWorktree.threads.length, 2);
  } finally {
    h.close();
  }
});

test("scope validation on worktree_id and explicit IDs, include_drafts on explicit sends, and explicit resend recovery", async () => {
  const h = await setupHarness();
  try {
    const tA1 = await h.call("threads.create", {
      key: "scope-a1",
      checkout: checkoutA1,
      title: "Alpha main",
      body: "Check main",
    });
    const tA2 = await h.call("threads.create", {
      key: "scope-a2",
      checkout: checkoutA2,
      title: "Alpha feat",
      body: "Check feat",
    });
    const tB1 = await h.call("threads.create", {
      key: "scope-b1",
      checkout: checkoutB1,
      title: "Beta main",
      body: "Check beta",
    });
    const draftA1 = await h.call("threads.create", {
      key: "scope-draft-a1",
      checkout: checkoutA1,
      title: "Alpha draft",
      body: "Draft text",
      draft: true,
    });

    // resolveScope rejects mismatched worktree_id with repo_key or project_id.
    await assert.rejects(
      h.call("inbox.sync", {
        repo_key: checkoutA1.repo_key,
        worktree_id: tB1.worktree_id,
      }),
      /worktree does not belong to project/,
    );
    await assert.rejects(
      h.call("inbox.sync", {
        project_id: tA1.project_id,
        worktree_id: tB1.worktree_id,
      }),
      /worktree does not belong to project/,
    );

    // deliveries.send rejects out-of-scope explicit thread_id and thread_ids atomically.
    await assert.rejects(
      h.call("deliveries.send", {
        key: "send-oos-single",
        repo_key: checkoutA1.repo_key,
        worktree_key: checkoutA1.worktree_key,
        thread_id: tB1.thread.id,
        target_session: "pi:s1",
      }),
      /outside scope/,
    );
    await assert.rejects(
      h.call("deliveries.send", {
        key: "send-oos-sibling",
        repo_key: checkoutA1.repo_key,
        worktree_key: checkoutA1.worktree_key,
        thread_id: tA2.thread.id,
        target_session: "pi:s1",
      }),
      /outside scope/,
    );
    await assert.rejects(
      h.call("deliveries.send", {
        key: "send-oos-batch",
        repo_key: checkoutA1.repo_key,
        worktree_key: checkoutA1.worktree_key,
        thread_ids: [tA1.thread.id, tB1.thread.id],
        target_session: "pi:s1",
      }),
      /outside scope/,
    );
    // Atomic rollback: tA1 was NOT dispatched when tB1 failed scope check.
    const tA1AfterRejectedBatch = await h.call("inbox.thread", {
      thread_id: tA1.thread.id,
    });
    assert.equal(tA1AfterRejectedBatch.thread.delivery, null);

    // include_drafts: false skips explicit draft thread_id and thread_ids without promoting draft.
    const skippedSingleDraft = await h.call("deliveries.send", {
      key: "send-skip-draft-single",
      repo_key: checkoutA1.repo_key,
      worktree_key: checkoutA1.worktree_key,
      thread_id: draftA1.thread.id,
      include_drafts: false,
      target_session: "pi:s1",
    });
    assert.deepEqual(skippedSingleDraft.items, []);
    assert.deepEqual(skippedSingleDraft.skipped_thread_ids, [
      draftA1.thread.id,
    ]);
    assert.equal(
      (await h.call("inbox.thread", { thread_id: draftA1.thread.id })).thread
        .status,
      "draft",
    );

    const skippedBatchDraft = await h.call("deliveries.send", {
      key: "send-skip-draft-batch",
      repo_key: checkoutA1.repo_key,
      worktree_key: checkoutA1.worktree_key,
      thread_ids: [tA1.thread.id, draftA1.thread.id],
      include_drafts: false,
      target_session: "pi:s1",
    });
    assert.equal(skippedBatchDraft.items.length, 1);
    assert.equal(skippedBatchDraft.items[0].thread_id, tA1.thread.id);
    assert.equal(skippedBatchDraft.items[0].generation, 1);
    assert.deepEqual(skippedBatchDraft.skipped_thread_ids, [draftA1.thread.id]);
    assert.equal(
      (await h.call("inbox.thread", { thread_id: draftA1.thread.id })).thread
        .status,
      "draft",
    );

    // Explicit resend of open thread with active sent delivery (unsent === false) bumps generation.
    const tA1Sent = await h.call("inbox.thread", { thread_id: tA1.thread.id });
    assert.equal(tA1Sent.thread.unsent, false);
    assert.equal(tA1Sent.thread.delivery.state, "sent");

    // Scope-wide implicit send still skips already-sent threads (unsent = 0).
    const implicitSend = await h.call("deliveries.send", {
      key: "implicit-send-none",
      repo_key: checkoutA1.repo_key,
      worktree_key: checkoutA1.worktree_key,
      include_drafts: false,
      target_session: "pi:s1",
    });
    assert.deepEqual(implicitSend.items, []);

    // Explicit thread_id resend recovers from failed local submission.
    const resentSent = await h.call("deliveries.send", {
      key: "explicit-resend-sent",
      repo_key: checkoutA1.repo_key,
      worktree_key: checkoutA1.worktree_key,
      thread_id: tA1.thread.id,
      target_session: "pi:s2",
      mode: "steer",
    });
    assert.equal(resentSent.items.length, 1);
    assert.equal(
      resentSent.items[0].delivery_id,
      skippedBatchDraft.items[0].delivery_id,
    );
    assert.equal(resentSent.items[0].generation, 2);
    assert.equal(resentSent.items[0].state, "sent");
    assert.equal(resentSent.items[0].mode, "steer");
    assert.equal(resentSent.items[0].target_session, "pi:s2");

    // Ack -> working, then explicit thread_ids resend also bumps generation and updates snapshot_seq.
    await h.call("deliveries.ack", {
      key: "ack-before-resend",
      delivery_id: resentSent.items[0].delivery_id,
      generation: 2,
    });
    const resentWorking = await h.call("deliveries.send", {
      key: "explicit-resend-working",
      repo_key: checkoutA1.repo_key,
      worktree_key: checkoutA1.worktree_key,
      thread_ids: [tA1.thread.id],
      target_session: "pi:s3",
    });
    assert.equal(resentWorking.items.length, 1);
    assert.equal(resentWorking.items[0].generation, 3);
    assert.equal(resentWorking.items[0].state, "sent");
    const afterResendGet = await h.call("deliveries.get", {
      delivery_id: resentWorking.items[0].delivery_id,
    });
    assert.equal(afterResendGet.delivery.snapshot_seq, resentWorking.cursor);

    // deliveries.deliver_queued rejects out-of-scope explicit thread_id and delivery_id.
    const queuedB = await h.call("deliveries.send", {
      key: "queue-b1",
      thread_id: tB1.thread.id,
    });
    await assert.rejects(
      h.call("deliveries.deliver_queued", {
        key: "dq-oos-thread",
        repo_key: checkoutA1.repo_key,
        worktree_key: checkoutA1.worktree_key,
        thread_id: tB1.thread.id,
        target_session: "pi:s1",
      }),
      /outside scope/,
    );
    await assert.rejects(
      h.call("deliveries.deliver_queued", {
        key: "dq-oos-delivery",
        repo_key: checkoutA1.repo_key,
        worktree_key: checkoutA1.worktree_key,
        delivery_id: queuedB.items[0].delivery_id,
        target_session: "pi:s1",
      }),
      /outside scope/,
    );
    // In-scope deliver_queued succeeds.
    const deliveredB = await h.call("deliveries.deliver_queued", {
      key: "dq-in-scope",
      repo_key: checkoutB1.repo_key,
      worktree_key: checkoutB1.worktree_key,
      delivery_id: queuedB.items[0].delivery_id,
      target_session: "pi:beta",
    });
    assert.equal(deliveredB.items.length, 1);
    assert.equal(deliveredB.items[0].generation, 2);
  } finally {
    h.close();
  }
});

test("deliveries.cancel enforces optional generation fence", async () => {
  const h = await setupHarness();
  try {
    const created = await h.call("threads.create", {
      key: "cancel-fence-create",
      checkout: checkoutA1,
      title: "Cancel fence",
      body: "Queue me",
    });
    const tid = created.thread.id;

    // Queue generation 1, then overwrite with generation 2 (still queued).
    const q1 = await h.call("deliveries.send", {
      key: "cancel-fence-q1",
      thread_id: tid,
    });
    const q2 = await h.call("deliveries.send", {
      key: "cancel-fence-q2",
      thread_id: tid,
    });
    assert.equal(q1.items[0].delivery_id, q2.items[0].delivery_id);
    assert.equal(q2.items[0].generation, 2);

    // Stale generation 1 cancel is rejected for both delivery_id and thread_id.
    await assert.rejects(
      h.call("deliveries.cancel", {
        key: "cancel-stale-by-delivery",
        delivery_id: q1.items[0].delivery_id,
        generation: 1,
        queued_only: true,
      }),
      /stale delivery generation/,
    );
    await assert.rejects(
      h.call("deliveries.cancel", {
        key: "cancel-stale-by-thread",
        thread_id: tid,
        generation: 1,
        queued_only: true,
      }),
      /stale delivery generation/,
    );

    // Matching generation 2 cancel succeeds.
    const canceled = await h.call("deliveries.cancel", {
      key: "cancel-current",
      delivery_id: q2.items[0].delivery_id,
      generation: 2,
      queued_only: true,
    });
    assert.equal(canceled.delivery_id, q2.items[0].delivery_id);
    assert.equal(
      (await h.call("inbox.thread", { thread_id: tid })).thread.delivery,
      null,
    );
  } finally {
    h.close();
  }
});

test("capture provenance rejects non-object JSON values on write and reads back cleanly", async () => {
  const h = await setupHarness();
  try {
    const invalidProvenances: unknown[] = [
      ["value"],
      "origin",
      42,
      true,
      false,
      null,
    ];
    for (let i = 0; i < invalidProvenances.length; i++) {
      await assert.rejects(
        h.call("threads.create", {
          key: `bad-prov-create-${i}`,
          checkout: checkoutA1,
          title: "Bad provenance",
          captures: [
            {
              kind: "text",
              label: "note",
              data: "hello",
              provenance: invalidProvenances[i],
            },
          ],
        }),
      );
    }

    const valid = await h.call("threads.create", {
      key: "good-prov-create",
      checkout: checkoutA1,
      title: "Good provenance",
      body: "Inspect",
      captures: [
        {
          kind: "file",
          label: "src/x.ts",
          path: "src/x.ts",
          data: "export const x = 1;",
          provenance: {},
        },
      ],
    });
    await assert.rejects(
      h.call("threads.reply", {
        key: "bad-prov-reply",
        thread_id: valid.thread.id,
        body: "Reply with bad provenance",
        captures: [
          { kind: "text", label: "bad", data: "hi", provenance: ["arr"] },
        ],
      }),
    );

    const loaded = await h.call("inbox.thread", { thread_id: valid.thread.id });
    assert.deepEqual(loaded.captures[0].provenance, {});
  } finally {
    h.close();
  }
});

test("per-thread capture byte cap enforces 4 MiB limit across existing and incoming captures", async () => {
  const h = await setupHarness();
  try {
    const chunk256KiB = "a".repeat(256 * 1024);
    // 15 captures * 256 KiB = 3.75 MiB succeeds on create.
    const created = await h.call("threads.create", {
      key: "cap-limit-create",
      checkout: checkoutA1,
      title: "Large captures",
      body: "Initial batch",
      captures: Array.from({ length: 15 }, (_, index) => ({
        kind: "text" as const,
        label: `chunk-${index}`,
        data: chunk256KiB,
      })),
    });
    const tid = created.thread.id;

    // Reply adding 2 * 256 KiB (= 4.25 MiB total) is rejected atomically.
    await assert.rejects(
      h.call("threads.reply", {
        key: "cap-limit-over-2",
        thread_id: tid,
        body: "Too many captures",
        captures: [
          { kind: "text", label: "over-1", data: chunk256KiB },
          { kind: "text", label: "over-2", data: chunk256KiB },
        ],
      }),
      /4 MiB limit/,
    );
    // Verify rollback: rejected reply left message and capture counts unchanged.
    const afterReject = await h.call("inbox.thread", { thread_id: tid });
    assert.equal(afterReject.messages.length, 1);
    assert.equal(afterReject.captures.length, 15);

    // Reply adding 1 * 256 KiB reaches exact 4 MiB cap and succeeds.
    await h.call("threads.reply", {
      key: "cap-limit-exact",
      thread_id: tid,
      body: "Exactly 4 MiB",
      captures: [{ kind: "text", label: "chunk-15", data: chunk256KiB }],
    });

    // Adding even 1 more byte of capture data fails.
    await assert.rejects(
      h.call("threads.reply", {
        key: "cap-limit-plus-1",
        thread_id: tid,
        body: "One byte over",
        captures: [{ kind: "text", label: "tiny", data: "x" }],
      }),
      /4 MiB limit/,
    );

    // Plain text reply without captures still succeeds on a thread at the 4 MiB capture cap.
    const textOnlyReply = await h.call("threads.reply", {
      key: "cap-limit-text-only",
      thread_id: tid,
      body: "No capture reply still works",
    });
    assert.equal(textOnlyReply.message.body, "No capture reply still works");
    const finalRead = await h.call("inbox.thread", { thread_id: tid });
    assert.equal(finalRead.captures.length, 16);
    assert.equal(finalRead.messages.length, 3);
  } finally {
    h.close();
  }
});

test("global and project-unassigned scopes, tags, inbox.sync filtering, and threads.organize", async () => {
  const h = await setupHarness();
  try {
    // 1. Create global threads (omitted target and explicit global: true) and tagged threads.
    const g1 = await h.call("threads.create", {
      key: "global-1",
      title: "Cross-cutting idea",
      body: "Explore unified theme tokens",
      tags: ["ideas", "ui", "ideas"],
    });
    assert.equal(g1.project_id, null);
    assert.equal(g1.worktree_id, null);
    assert.deepEqual(g1.thread.tags, ["ideas", "ui"]);

    const g2 = await h.call("threads.create", {
      key: "global-2",
      global: true,
      title: "Global todo",
      body: "Review backup schedule",
      tags: ["todo"],
    });
    assert.equal(g2.project_id, null);

    // 2. Create project-unassigned thread via checkout + project_only: true (no worktree row created).
    const pu1 = await h.call("threads.create", {
      key: "proj-unassigned-1",
      checkout: checkoutA1,
      project_only: true,
      title: "Backlog item",
      body: "Refactor retry loop",
      tags: ["backlog", "ideas"],
    });
    assert.ok(pu1.project_id);
    assert.equal(pu1.worktree_id, null);
    assert.deepEqual(pu1.thread.tags, ["backlog", "ideas"]);

    const beforeWorktreeSync = await h.call("inbox.sync", {
      scope: "project",
      repo_key: checkoutA1.repo_key,
    });
    assert.deepEqual(beforeWorktreeSync.worktrees, []);

    // 3. Create worktree thread in A1 and batch with mixed global/project_only/tags.
    const wt1 = await h.call("threads.create", {
      key: "wt-1",
      checkout: checkoutA1,
      title: "Worktree bug",
      body: "Fix timeout",
      tags: ["bug"],
    });
    assert.equal(wt1.project_id, pu1.project_id);
    assert.ok(wt1.worktree_id);

    const batch = await h.call("threads.create", {
      key: "batch-mixed",
      checkout: checkoutA1,
      project_only: true,
      tags: ["backlog"],
      items: [
        { item_key: "a", title: "Inherited unassigned", body: "Item A" },
        {
          item_key: "b",
          global: true,
          title: "Explicit global",
          body: "Item B",
          tags: ["feedback"],
        },
      ],
    });
    assert.equal(batch.items[0].project_id, pu1.project_id);
    assert.equal(batch.items[0].worktree_id, null);
    assert.deepEqual(batch.items[0].thread.tags, ["backlog"]);
    assert.equal(batch.items[1].project_id, null);
    assert.equal(batch.items[1].worktree_id, null);
    assert.deepEqual(batch.items[1].thread.tags, ["feedback"]);

    // Reject invalid tags or conflicting target flags.
    await assert.rejects(
      h.call("threads.create", {
        key: "bad-tag",
        title: "Bad tag",
        tags: ["NotValid"],
      }),
      /invalid tag/,
    );
    await assert.rejects(
      h.call("threads.create", {
        key: "bad-proj-only",
        project_id: pu1.project_id,
        project_only: true,
        title: "Bad",
      }),
      /project_only requires checkout/,
    );
    await assert.rejects(
      h.call("threads.create", {
        key: "bad-global-combo",
        global: true,
        checkout: checkoutA1,
        title: "Bad",
      }),
      /global cannot be combined/,
    );

    // 4. Sync scope & tag filtering + returned tags/worktrees metadata.
    const globalSync = await h.call("inbox.sync", { scope: "global" });
    assert.deepEqual(
      globalSync.threads.map((t: { id: string }) => t.id).sort(),
      [batch.items[1].thread.id, g1.thread.id, g2.thread.id].sort(),
    );
    assert.deepEqual(globalSync.tags, ["feedback", "ideas", "todo", "ui"]);

    const unassignedSync = await h.call("inbox.sync", {
      scope: "project",
      repo_key: checkoutA1.repo_key,
      worktree_key: checkoutA1.worktree_key,
      unassigned_only: true,
    });
    assert.equal(unassignedSync.worktree.id, wt1.worktree_id);
    assert.equal(unassignedSync.worktrees.length, 1);
    assert.deepEqual(
      unassignedSync.threads.map((t: { id: string }) => t.id).sort(),
      [batch.items[0].thread.id, pu1.thread.id].sort(),
    );
    assert.deepEqual(unassignedSync.tags, ["backlog", "ideas"]);

    const wtSync = await h.call("inbox.sync", {
      repo_key: checkoutA1.repo_key,
      worktree_key: checkoutA1.worktree_key,
    });
    assert.deepEqual(
      wtSync.threads.map((t: { id: string }) => t.id),
      [wt1.thread.id],
    );

    // Multi-tag AND filtering across all scopes.
    const ideasAll = await h.call("inbox.sync", {
      scope: "all",
      tag: "ideas",
    });
    assert.deepEqual(
      ideasAll.threads.map((t: { id: string }) => t.id).sort(),
      [g1.thread.id, pu1.thread.id].sort(),
    );
    assert.equal(ideasAll.worktrees.length, 1);
    assert.deepEqual(ideasAll.tags, [
      "backlog",
      "bug",
      "feedback",
      "ideas",
      "todo",
      "ui",
    ]);

    const ideasUi = await h.call("inbox.sync", {
      scope: "all",
      tags: ["ideas", "ui"],
    });
    assert.deepEqual(
      ideasUi.threads.map((t: { id: string }) => t.id),
      [g1.thread.id],
    );

    // 5. Quiet-poll `after` cursor invalidation on BOTH old and new scopes when moving.
    const oldUnassignedCursor = unassignedSync.cursor;
    const oldA2Sync = await h.call("inbox.sync", {
      checkout: undefined,
      repo_key: checkoutA2.repo_key,
      worktree_key: checkoutA2.worktree_key,
    });
    assert.deepEqual(oldA2Sync.threads, []);

    const movedToA2 = await h.call("threads.organize", {
      key: "move-pu1-to-a2",
      thread_id: pu1.thread.id,
      checkout: checkoutA2,
      remove_tags: ["backlog"],
      add_tags: ["in-progress"],
    });
    assert.equal(movedToA2.thread.project_id, pu1.project_id);
    assert.ok(movedToA2.thread.worktree_id);
    assert.notEqual(movedToA2.thread.worktree_id, wt1.worktree_id);
    assert.deepEqual(movedToA2.thread.tags, ["ideas", "in-progress"]);

    // Old scope (project unassigned) must NOT short-circuit to unchanged: true!
    const unassignedAfterMove = await h.call("inbox.sync", {
      scope: "project",
      repo_key: checkoutA1.repo_key,
      unassigned_only: true,
      after: oldUnassignedCursor,
    });
    assert.equal(unassignedAfterMove.unchanged, false);
    assert.deepEqual(
      unassignedAfterMove.threads.map((t: { id: string }) => t.id),
      [batch.items[0].thread.id],
    );

    // New scope (worktree A2) sees the moved thread.
    const a2AfterMove = await h.call("inbox.sync", {
      repo_key: checkoutA2.repo_key,
      worktree_key: checkoutA2.worktree_key,
    });
    assert.deepEqual(
      a2AfterMove.threads.map((t: { id: string }) => t.id),
      [pu1.thread.id],
    );

    // Idempotent replay on threads.organize returns identical result.
    const replayed = await h.call("threads.organize", {
      key: "move-pu1-to-a2",
      thread_id: pu1.thread.id,
      checkout: checkoutA2,
      remove_tags: ["backlog"],
      add_tags: ["in-progress"],
    });
    assert.deepEqual(replayed, movedToA2);

    // Move worktree thread to global and replace tags.
    const wt1BeforeMoveCursor = (
      await h.call("inbox.sync", {
        repo_key: checkoutA1.repo_key,
        worktree_key: checkoutA1.worktree_key,
      })
    ).cursor;
    const globalBeforeMoveCursor = (
      await h.call("inbox.sync", { scope: "global" })
    ).cursor;

    const movedToGlobal = await h.call("threads.organize", {
      key: "move-wt1-global",
      thread_id: wt1.thread.id,
      global: true,
      tags: ["postmortem"],
    });
    assert.equal(movedToGlobal.thread.project_id, null);
    assert.equal(movedToGlobal.thread.worktree_id, null);
    assert.deepEqual(movedToGlobal.thread.tags, ["postmortem"]);

    const wt1AfterMove = await h.call("inbox.sync", {
      repo_key: checkoutA1.repo_key,
      worktree_key: checkoutA1.worktree_key,
      after: wt1BeforeMoveCursor,
    });
    assert.equal(wt1AfterMove.unchanged, false);
    assert.deepEqual(wt1AfterMove.threads, []);

    const globalAfterMove = await h.call("inbox.sync", {
      scope: "global",
      after: globalBeforeMoveCursor,
    });
    assert.equal(globalAfterMove.unchanged, false);
    assert.ok(
      globalAfterMove.threads.some(
        (t: { id: string }) => t.id === wt1.thread.id,
      ),
    );
  } finally {
    h.close();
  }
});

test("explicit delivery works on global/unassigned threads and survives organizing into a new worktree while working", async () => {
  const h = await setupHarness();
  try {
    const globalThread = await h.call("threads.create", {
      key: "deliv-global",
      title: "Global task",
      body: "Create a worktree and implement feature X",
      tags: ["todo"],
    });
    const unassignedThread = await h.call("threads.create", {
      key: "deliv-unassigned",
      checkout: checkoutA1,
      project_only: true,
      title: "Project backlog task",
      body: "Spin up a worktree for feature Y",
      tags: ["backlog"],
    });
    const worktreeThread = await h.call("threads.create", {
      key: "deliv-wt",
      checkout: checkoutA1,
      title: "Worktree task",
      body: "Fix local bug",
    });

    // Bulk worktree send only sends worktreeThread (never global or unassigned).
    const bulkSend = await h.call("deliveries.send", {
      key: "bulk-wt-only",
      repo_key: checkoutA1.repo_key,
      worktree_key: checkoutA1.worktree_key,
      target_session: "agent-wt1",
    });
    assert.deepEqual(
      bulkSend.items.map((i: { thread_id: string }) => i.thread_id),
      [worktreeThread.thread.id],
    );

    // Explicit single-thread send works on global and unassigned threads.
    const sentGlobal = await h.call("deliveries.send", {
      key: "send-global",
      thread_id: globalThread.thread.id,
      target_session: "agent-global",
    });
    assert.equal(sentGlobal.items.length, 1);

    const sentUnassigned = await h.call("deliveries.send", {
      key: "send-unassigned",
      thread_id: unassignedThread.thread.id,
      target_session: "agent-a2",
    });
    const dItem = sentUnassigned.items[0];
    const acked = await h.call("deliveries.ack", {
      key: "ack-unassigned",
      delivery_id: dItem.delivery_id,
      generation: dItem.generation,
    });
    assert.equal(acked.state, "working");

    // Agent creates a new git worktree and moves the thread into it while working.
    const organized = await h.call("threads.organize", {
      key: "agent-move-working",
      thread_id: unassignedThread.thread.id,
      checkout: checkoutA2,
      remove_tags: ["backlog"],
    });
    assert.ok(organized.thread.worktree_id);
    assert.equal(organized.thread.delivery.id, dItem.delivery_id);
    assert.equal(organized.thread.delivery.state, "working");

    // Delivery finishes cleanly with generation fencing intact.
    const finished = await h.call("deliveries.finish", {
      key: "finish-moved",
      delivery_id: dItem.delivery_id,
      generation: dItem.generation,
      body: "Created worktree and implemented feature Y.",
      harness: "pi",
    });
    assert.equal(finished.state, "completed");

    const finalThread = await h.call("inbox.thread", {
      thread_id: unassignedThread.thread.id,
    });
    assert.equal(finalThread.thread.worktree_id, organized.thread.worktree_id);
    assert.equal(finalThread.messages.length, 2);
  } finally {
    h.close();
  }
});

test("replaying an unexpired pre-0014 receipt without thread.tags passes output validation", async () => {
  const h = await setupHarness();
  try {
    const first = await h.call("threads.create", {
      key: "pre-0014-replay",
      checkout: checkoutA1,
      title: "Legacy receipt",
      body: "Original body",
    });
    const row = h.db.sql
      .exec<{ result_json: string }>(
        "SELECT result_json FROM receipts WHERE key=?",
        "pre-0014-replay",
      )
      .one();
    const legacy = JSON.parse(row.result_json);
    delete legacy.thread.tags;
    h.db.sql.exec(
      "UPDATE receipts SET result_json=? WHERE key=?",
      JSON.stringify(legacy),
      "pre-0014-replay",
    );

    const replayed = await h.call("threads.create", {
      key: "pre-0014-replay",
      checkout: checkoutA1,
      title: "Legacy receipt",
      body: "Original body",
    });
    assert.equal(replayed.thread.id, first.thread.id);
    assert.deepEqual(replayed.thread.tags, []);
  } finally {
    h.close();
  }
});
