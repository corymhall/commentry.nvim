import type { Sql, SqlReader } from "apps";
import type { In } from "./api.js";
import * as Cap from "./captures.js";
import * as C from "./core.js";

type ThreadItem = NonNullable<In<"create">["items"]>[number];

function createOne(
  tx: SqlReader,
  item: Omit<ThreadItem, "item_key">,
  caps: readonly Cap.PreparedCapture[],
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
  const capture_ids = Cap.insertCaptures(tx, ref, caps, now);
  return {
    thread: C.getThread(tx, tid),
    message_id,
    capture_ids,
    project_id,
    worktree_id,
  };
}

export async function threadsCreate(sql: Sql, input: In<"create">) {
  const agent = C.runtime(input.agent_runtime),
    batch = input.items !== undefined;
  C.ok(batch !== (input.title !== undefined), "specify either title or items");
  if (!batch) {
    const caps = await Cap.prepareCaptures(input.captures);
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
      caps: await Cap.prepareCaptures(it.captures),
    })),
  );
  return C.write(sql, "threads.create", input, (tx) => ({
    items: prep.map(({ it, caps }) => ({
      item_key: it.item_key,
      ...createOne(
        tx,
        {
          ...(it.checkout || it.project_id
            ? {}
            : {
                checkout: input.checkout,
                project_id: input.project_id,
                worktree_id: input.worktree_id,
              }),
          ...it,
        },
        caps,
        agent,
      ),
    })),
    cursor: C.head(tx),
  }));
}

export async function threadsEditDraft(sql: Sql, input: In<"edit_draft">) {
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
    const cursor = C.log(tx, "thread.edited", msg.id, t, true, now);
    return { thread: C.getThread(tx, t.id), message_id: msg.id, cursor };
  });
}

export async function threadsDiscardDraft(
  sql: Sql,
  input: In<"discard_draft">,
) {
  return C.write(sql, "threads.discard_draft", input, (tx) => {
    const t = C.getThread(tx, input.thread_id);
    C.ok(t.status === "draft", "only draft threads can be discarded");
    tx.exec("UPDATE threads SET status='discarded' WHERE id=?", t.id);
    return { thread_id: t.id, cursor: C.log(tx, "thread.discarded", t.id, t) };
  });
}

export async function threadsReply(sql: Sql, input: In<"reply">) {
  C.text(input.body, 16384, "message body");
  const agent = C.runtime(input.agent_runtime),
    caps = await Cap.prepareCaptures(input.captures);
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
    const capture_ids = Cap.insertCaptures(tx, t, caps, now);
    return {
      message,
      capture_ids,
      thread: C.getThread(tx, t.id),
      cursor: C.head(tx),
    };
  });
}

export async function threadsReadState(sql: Sql, input: In<"read_state">) {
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

export async function threadsResolve(sql: Sql, input: In<"resolve">) {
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
