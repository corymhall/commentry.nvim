import type { Sql, SqlReader, SqlRow } from "apps";
import * as C from "./core.js";

const pathKinds =
  "'thread.created','thread.edited','thread.discarded','thread.resolved','thread.reopened','message.created','capture.created','delivery.queued','delivery.sent','delivery.working','delivery.completed','delivery.canceled'";

type ThreadItem = {
  title: string;
  body?: string;
  draft?: boolean;
  checkout?: C.CheckoutInput;
  project_id?: string;
  worktree_id?: string;
  origin_thread_id?: string;
  captures?: readonly C.CaptureInput[];
};

export function inboxSync(
  sql: SqlReader,
  input: C.ScopeInput & {
    after?: number;
    paths_after?: number;
    limit?: number;
    after_id?: string;
    thread_id?: string;
    known_content_seq?: number;
    include_resolved?: boolean;
  },
) {
  const s = C.resolveScope(sql, input),
    current = C.head(sql);
  if (input.after !== undefined) {
    const since = C.int(input.after, 0, Number.MAX_SAFE_INTEGER, "after");
    if (
      since === current ||
      (since < current &&
        (s.empty ||
          (s.kind !== "all" &&
            !C.first(
              sql,
              `SELECT 1 FROM changes c WHERE c.seq>?${s.where("c")} LIMIT 1`,
              since,
              ...s.args,
            ))))
    ) {
      return { unchanged: true, cursor: current };
    }
  }
  const size = C.int(input.limit ?? 100, 1, 100, "limit"),
    res = input.include_resolved === false ? " AND t.status<>'resolved'" : "";
  const raw = s.empty
    ? []
    : C.queryThreads(
        sql,
        `${s.where("t")}${res} AND t.id>? ORDER BY t.id ASC LIMIT ?`,
        ...s.args,
        input.after_id ?? "",
        size + 1,
      );
  const threads = raw.slice(0, size),
    next = raw.length > size ? threads[threads.length - 1]!.id : null;
  const changed_paths =
    input.paths_after === undefined
      ? undefined
      : s.empty
        ? []
        : C.all<{ path: string }>(
            sql,
            `SELECT DISTINCT cap.path FROM changes c JOIN captures cap ON cap.thread_id=c.thread_id WHERE c.seq>?${s.where("c")} AND c.kind IN (${pathKinds}) AND cap.path IS NOT NULL ORDER BY cap.path ASC`,
            C.int(input.paths_after, 0, current, "paths_after"),
            ...s.args,
          ).map((r) => r.path);
  const row =
    input.thread_id && !s.empty
      ? (threads.find((t) => t.id === input.thread_id) ??
        C.queryThreads(
          sql,
          ` AND t.id=?${s.where("t")}`,
          input.thread_id,
          ...s.args,
        )[0])
      : undefined;
  const thread =
    row && input.known_content_seq !== row.content_seq
      ? {
          summary: row,
          messages: C.readMessages(sql, row.id, current),
          captures: C.readCaptures(sql, row.id, current),
        }
      : undefined;
  return {
    unchanged: false,
    cursor: current,
    ...(s.kind === "project"
      ? { project: s.project }
      : s.kind === "worktree"
        ? { project: s.project, worktree: s.worktree }
        : {
            projects: C.all(
              sql,
              "SELECT * FROM projects ORDER BY name ASC, id ASC LIMIT 100",
            ),
          }),
    threads,
    next,
    ...(changed_paths !== undefined ? { changed_paths } : {}),
    ...(thread ? { thread } : {}),
  };
}

export function inboxThread(
  sql: SqlReader,
  input: { thread_id: string; snapshot?: number },
) {
  const current = C.head(sql),
    snapshot = C.int(input.snapshot ?? current, 0, current, "snapshot"),
    thread = C.getThread(sql, input.thread_id);
  return {
    thread,
    messages: C.readMessages(sql, thread.id, snapshot),
    captures: C.readCaptures(sql, thread.id, snapshot),
    snapshot,
  };
}

export function inboxLocations(
  sql: SqlReader,
  input: C.ScopeInput & { path?: string; after?: number; limit?: number },
) {
  const s = C.resolveScope(sql, input),
    prev = C.int(input.after ?? 0, 0, Number.MAX_SAFE_INTEGER, "after"),
    size = C.int(input.limit ?? 20, 1, 50, "limit"),
    snapshot = C.head(sql);
  if (s.empty) return { items: [], cursor: prev, has_more: false, snapshot };
  const rows = C.all<SqlRow>(
    sql,
    `SELECT ${C.captureCols}, t.title AS t_title, t.status AS t_status, t.unread AS t_unread, t.unsent AS t_unsent, t.created_at AS t_created_at,
       (SELECT json_object('author_kind',m.author_kind,'author_label',m.author_label,'body',m.body) FROM messages m WHERE m.thread_id=t.id ORDER BY m.seq DESC LIMIT 1) AS latest_json
     FROM captures c JOIN blobs b ON b.digest=c.digest JOIN (${C.threadSelect}) t ON t.id=c.thread_id
     WHERE t.status<>'discarded'${s.where("t")} AND c.path IS NOT NULL AND c.seq>?${input.path !== undefined ? " AND c.path=?" : ""} ORDER BY c.seq ASC LIMIT ?`,
    ...s.args,
    prev,
    ...(input.path !== undefined ? [input.path] : []),
    size + 1,
  );
  const page = rows.slice(0, size);
  const items = page.map(
    ({
      t_title,
      t_status,
      t_unread,
      t_unsent,
      t_created_at,
      latest_json,
      ...cap
    }) => ({
      thread_id: cap.thread_id,
      title: t_title,
      status: t_status,
      unread: t_unread === 1,
      unsent: t_unsent === 1,
      created_at: t_created_at,
      latest_message:
        typeof latest_json === "string" ? JSON.parse(latest_json) : null,
      capture: C.mapCapture(cap),
    }),
  );
  return {
    items,
    cursor: page.length ? (page[page.length - 1]!.seq as number) : prev,
    has_more: rows.length > size,
    snapshot,
  };
}

export function inboxChanges(
  sql: SqlReader,
  input: C.ScopeInput & { after?: number; limit?: number; thread_id?: string },
) {
  const s = C.resolveScope(sql, input),
    prev = C.int(input.after ?? 0, 0, Number.MAX_SAFE_INTEGER, "after"),
    size = C.int(input.limit ?? 50, 1, 100, "limit");
  if (s.empty) return { items: [], cursor: prev, has_more: false };
  const rows = C.all(
    sql,
    `SELECT seq,project_id,worktree_id,thread_id,kind,record_id,at FROM changes c WHERE c.seq>?${s.where("c")}${input.thread_id ? " AND c.thread_id=?" : ""} ORDER BY c.seq ASC LIMIT ?`,
    prev,
    ...s.args,
    ...(input.thread_id ? [input.thread_id] : []),
    size + 1,
  );
  const items = rows.slice(0, size);
  return {
    items,
    cursor: items.length ? (items[items.length - 1]!.seq as number) : prev,
    has_more: rows.length > size,
  };
}

function createOne(
  tx: SqlReader,
  item: ThreadItem,
  caps: readonly C.PreparedCapture[],
  agent: string | null,
) {
  C.text(item.title, 512, "title");
  if (item.body !== undefined) C.text(item.body, 16384, "message body");
  if (item.draft)
    C.ok(
      !agent && item.body !== undefined,
      agent
        ? "agent threads cannot be created as drafts"
        : "draft thread requires an opening body",
    );
  C.ok(
    Boolean(item.checkout) !== Boolean(item.project_id),
    "specify checkout or project_id, not both",
  );
  let project_id: string,
    worktree_id: string | null = null;
  if (item.checkout) {
    C.ok(!item.worktree_id, "specify checkout or worktree_id, not both");
    ({ project_id, worktree_id } = C.ensureCheckout(tx, item.checkout));
  } else {
    C.ok(
      C.first(tx, "SELECT 1 FROM projects WHERE id=?", item.project_id!),
      "unknown project",
    );
    project_id = item.project_id!;
    if (item.worktree_id) {
      C.ok(
        C.first(
          tx,
          "SELECT 1 FROM worktrees WHERE id=? AND project_id=?",
          item.worktree_id,
          project_id,
        ),
        "unknown worktree",
      );
      worktree_id = item.worktree_id;
    }
  }
  if (item.origin_thread_id) C.getThread(tx, item.origin_thread_id);
  const now = Date.now(),
    tid = C.id(),
    kind = agent ? ("agent" as const) : ("human" as const);
  tx.exec(
    "INSERT INTO threads(id,project_id,worktree_id,title,status,author_kind,author_label,origin_thread_id,created_at) VALUES (?,?,?,?,?,?,?,?,?)",
    tid,
    project_id,
    worktree_id,
    item.title,
    item.draft ? "draft" : "open",
    kind,
    agent,
    item.origin_thread_id ?? null,
    now,
  );
  const ref = { id: tid, project_id, worktree_id };
  C.log(tx, "thread.created", tid, ref, true, now);
  const message_id =
    item.body !== undefined
      ? (C.insertMessage(tx, ref, kind, agent, item.body, null, null, now)
          .id as string)
      : null;
  const capture_ids = C.insertCaptures(tx, ref, caps, now);
  return {
    thread: C.getThread(tx, tid),
    message_id,
    capture_ids,
    project_id,
    worktree_id,
  };
}

export async function threadsCreate(
  sql: Sql,
  input: {
    key: string;
    checkout?: C.CheckoutInput;
    project_id?: string;
    worktree_id?: string;
    agent_runtime?: string;
    title?: string;
    body?: string;
    draft?: boolean;
    origin_thread_id?: string;
    captures?: readonly C.CaptureInput[];
    items?: readonly (ThreadItem & { item_key: string })[];
  },
) {
  const agent = C.runtime(input.agent_runtime),
    batch = input.items !== undefined;
  C.ok(batch !== (input.title !== undefined), "specify either title or items");
  if (!batch) {
    const caps = await C.prepareCaptures(input.captures);
    return C.write(sql, "threads.create", input, (tx) => ({
      ...createOne(tx, { ...input, title: input.title! }, caps, agent),
      cursor: C.head(tx),
    }));
  }
  const raw = input.items!;
  C.ok(
    raw.length >= 1 &&
      raw.length <= 25 &&
      new Set(raw.map((i) => i.item_key)).size === raw.length,
    "items requires 1 to 25 distinct item_key values",
  );
  const prep = await Promise.all(
    raw.map(async (it) => ({
      it: (C.text(it.item_key, 160, "item_key"), it),
      caps: await C.prepareCaptures(it.captures),
    })),
  );
  return C.write(sql, "threads.create", input, (tx) => ({
    items: prep.map(({ it, caps }) => {
      const dst =
        it.checkout || it.project_id
          ? {}
          : {
              checkout: input.checkout,
              project_id: input.project_id,
              worktree_id: input.worktree_id,
            };
      return {
        item_key: it.item_key,
        ...createOne(tx, { ...dst, ...it }, caps, agent),
      };
    }),
    cursor: C.head(tx),
  }));
}

export async function threadsEditDraft(
  sql: Sql,
  input: { key: string; thread_id: string; title: string; body: string },
) {
  C.text(input.title, 512, "title");
  C.text(input.body, 16384, "message body");
  return C.write(sql, "threads.edit_draft", input, (tx) => {
    const t = C.getThread(tx, input.thread_id);
    C.ok(t.status === "draft", "only draft threads can be edited");
    const msg = C.first<{ id: string }>(
      tx,
      "SELECT id FROM messages WHERE thread_id=? ORDER BY seq ASC LIMIT 1",
      t.id,
    );
    C.ok(msg, "draft thread has no opening message");
    const now = Date.now();
    tx.exec("UPDATE threads SET title=? WHERE id=?", input.title, t.id);
    tx.exec(
      "UPDATE messages SET body=?,edited_at=? WHERE id=?",
      input.body,
      now,
      msg.id,
    );
    return {
      thread: C.getThread(tx, t.id),
      message_id: msg.id,
      cursor: C.log(tx, "thread.edited", msg.id, t, true, now),
    };
  });
}

export async function threadsDiscardDraft(
  sql: Sql,
  input: { key: string; thread_id: string },
) {
  return C.write(sql, "threads.discard_draft", input, (tx) => {
    const t = C.getThread(tx, input.thread_id);
    C.ok(t.status === "draft", "only draft threads can be discarded");
    tx.exec("UPDATE threads SET status='discarded' WHERE id=?", t.id);
    return { thread_id: t.id, cursor: C.log(tx, "thread.discarded", t.id, t) };
  });
}

export async function threadsReply(
  sql: Sql,
  input: {
    key: string;
    thread_id: string;
    body: string;
    reply_to_id?: string;
    agent_runtime?: string;
    captures?: readonly C.CaptureInput[];
  },
) {
  C.text(input.body, 16384, "message body");
  const agent = C.runtime(input.agent_runtime),
    caps = await C.prepareCaptures(input.captures);
  return C.write(sql, "threads.reply", input, (tx) => {
    const t = C.getThread(tx, input.thread_id);
    C.ok(t.status !== "draft", "cannot reply to an unsent draft");
    if (input.reply_to_id)
      C.ok(
        C.first(
          tx,
          "SELECT 1 FROM messages WHERE id=? AND thread_id=?",
          input.reply_to_id,
          t.id,
        ),
        "reply_to_id does not belong to this thread",
      );
    const now = Date.now(),
      message = C.insertMessage(
        tx,
        t,
        agent ? "agent" : "human",
        agent,
        input.body,
        input.reply_to_id ?? null,
        null,
        now,
      );
    return {
      message,
      capture_ids: C.insertCaptures(tx, t, caps, now),
      thread: C.getThread(tx, t.id),
      cursor: C.head(tx),
    };
  });
}

export async function threadsReadState(
  sql: Sql,
  input: {
    key: string;
    thread_id: string;
    seen_seq?: number;
    unread?: boolean;
  },
) {
  C.ok(
    input.seen_seq !== undefined || input.unread !== undefined,
    "specify seen_seq or unread",
  );
  return C.write(sql, "threads.read_state", input, (tx) => {
    const t = C.getThread(tx, input.thread_id),
      current = C.head(tx);
    let cursor = current;
    if (input.unread === true) {
      tx.exec("UPDATE threads SET unread_override=1 WHERE id=?", t.id);
      cursor = C.log(tx, "thread.unread", t.id, t);
    } else {
      const nextSeen = Math.max(
        t.seen_seq,
        input.seen_seq !== undefined
          ? C.int(input.seen_seq, 0, current, "seen_seq")
          : t.last_seq,
      );
      const changed = nextSeen > t.seen_seq || t.unread;
      tx.exec(
        "UPDATE threads SET seen_seq=?,unread_override=0 WHERE id=?",
        nextSeen,
        t.id,
      );
      if (changed) cursor = C.log(tx, "thread.seen", t.id, t);
    }
    return { thread: C.getThread(tx, t.id), cursor };
  });
}

export async function threadsResolve(
  sql: Sql,
  input: { key: string; thread_id: string; resolved: boolean },
) {
  return C.write(sql, "threads.resolve", input, (tx) => {
    const t = C.getThread(tx, input.thread_id);
    C.ok(t.status !== "draft", "cannot resolve an unsent draft");
    const target = input.resolved ? "resolved" : "open";
    let cursor = C.head(tx);
    if (t.status !== target) {
      tx.exec("UPDATE threads SET status=? WHERE id=?", target, t.id);
      cursor = C.log(
        tx,
        input.resolved ? "thread.resolved" : "thread.reopened",
        t.id,
        t,
      );
    }
    return { thread: C.getThread(tx, t.id), cursor };
  });
}
