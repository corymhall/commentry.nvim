import type { SqlReader, SqlRow } from "apps";
import type { In } from "./api.js";
import * as Cap from "./captures.js";
import * as C from "./core.js";

const pathKinds =
  "'thread.created','thread.edited','thread.discarded','thread.resolved','thread.reopened','message.created','capture.created','delivery.queued','delivery.sent','delivery.working','delivery.completed','delivery.canceled'";

export function inboxSync(sql: SqlReader, i: In<"sync">) {
  const s = C.resolveScope(sql, i),
    current = C.head(sql);
  if (i.after !== undefined) {
    const since = C.int(i.after, 0, Number.MAX_SAFE_INTEGER, "after");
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
  const size = C.int(i.limit ?? 100, 1, 100, "limit"),
    res = i.include_resolved === false ? " AND t.status<>'resolved'" : "";
  const raw = s.empty
    ? []
    : C.queryThreads(
        sql,
        `${s.where("t")}${res} AND t.id>? ORDER BY t.id ASC LIMIT ?`,
        ...s.args,
        i.after_id ?? "",
        size + 1,
      );
  const threads = raw.slice(0, size),
    next = raw.length > size ? threads[threads.length - 1]!.id : null;
  let changed_paths: string[] | undefined;
  if (i.paths_after !== undefined) {
    const p = C.int(i.paths_after, 0, Number.MAX_SAFE_INTEGER, "paths_after");
    changed_paths = s.empty
      ? []
      : C.all<{ path: string }>(
          sql,
          `SELECT DISTINCT cap.path FROM changes c JOIN captures cap ON cap.thread_id=c.thread_id WHERE c.seq>?${s.where("c")} AND c.kind IN (${pathKinds}) AND cap.path IS NOT NULL ORDER BY cap.path ASC`,
          p > current ? 0 : p,
          ...s.args,
        ).map((r) => r.path);
  }
  const row =
    i.thread_id && !s.empty
      ? (threads.find((t) => t.id === i.thread_id) ??
        C.queryThreads(
          sql,
          ` AND t.id=?${s.where("t")}`,
          i.thread_id,
          ...s.args,
        )[0])
      : undefined;
  const thread =
    row && i.known_content_seq !== row.content_seq
      ? {
          summary: row,
          messages: C.readMessages(sql, row.id, current),
          captures: Cap.readCaptures(sql, row.id, current),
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

export function inboxThread(sql: SqlReader, i: In<"thread">) {
  const current = C.head(sql),
    snapshot = C.int(i.snapshot ?? current, 0, current, "snapshot"),
    thread = C.getThread(sql, i.thread_id);
  return {
    thread,
    messages: C.readMessages(sql, thread.id, snapshot),
    captures: Cap.readCaptures(sql, thread.id, snapshot),
    snapshot,
  };
}

export function inboxLocations(sql: SqlReader, i: In<"locations">) {
  const s = C.resolveScope(sql, i),
    prev = C.int(i.after ?? 0, 0, Number.MAX_SAFE_INTEGER, "after"),
    size = C.int(i.limit ?? 20, 1, 50, "limit"),
    snapshot = C.head(sql);
  if (s.empty) return { items: [], cursor: prev, has_more: false, snapshot };
  const rows = C.all<SqlRow>(
    sql,
    `SELECT ${Cap.captureCols}, t.title AS t_title, t.status AS t_status, t.unread AS t_unread, t.unsent AS t_unsent, t.created_at AS t_created_at,
       (SELECT json_object('author_kind',m.author_kind,'author_label',m.author_label,'body',m.body) FROM messages m WHERE m.thread_id=t.id ORDER BY m.seq DESC LIMIT 1) AS latest_json
     FROM captures c JOIN blobs b ON b.digest=c.digest JOIN (${C.threadSelect}) t ON t.id=c.thread_id
     WHERE t.status<>'discarded'${s.where("t")} AND c.path IS NOT NULL AND c.seq>?${i.path !== undefined ? " AND c.path=?" : ""} ORDER BY c.seq ASC LIMIT ?`,
    ...s.args,
    prev,
    ...(i.path !== undefined ? [i.path] : []),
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
      capture: Cap.mapCapture(cap),
    }),
  );
  return {
    items,
    cursor: page.length ? (page[page.length - 1]!.seq as number) : prev,
    has_more: rows.length > size,
    snapshot,
  };
}

export function inboxChanges(sql: SqlReader, i: In<"changes">) {
  const s = C.resolveScope(sql, i),
    prev = C.int(i.after ?? 0, 0, Number.MAX_SAFE_INTEGER, "after"),
    size = C.int(i.limit ?? 50, 1, 100, "limit");
  if (s.empty) return { items: [], cursor: prev, has_more: false };
  const rows = C.all(
    sql,
    `SELECT seq,project_id,worktree_id,thread_id,kind,record_id,at FROM changes c WHERE c.seq>?${s.where("c")}${i.thread_id ? " AND c.thread_id=?" : ""} ORDER BY c.seq ASC LIMIT ?`,
    prev,
    ...s.args,
    ...(i.thread_id ? [i.thread_id] : []),
    size + 1,
  );
  const items = rows.slice(0, size);
  return {
    items,
    cursor: items.length ? (items[items.length - 1]!.seq as number) : prev,
    has_more: rows.length > size,
  };
}
