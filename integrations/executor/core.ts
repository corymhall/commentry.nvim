import type { Sql, SqlReader, SqlRow } from "apps";
import type { CheckoutIn, In } from "./api.js";

export const receiptRetentionMs = 30 * 24 * 60 * 60 * 1000;
const bytes = (s: string) => new TextEncoder().encode(s);
export const id = () => crypto.randomUUID();
export type Val = string | number | null;
export type ThreadSummary = Record<string, unknown> & {
  id: string;
  project_id: string;
  worktree_id: string | null;
  status: string;
  seen_seq: number;
  last_seq: number;
  content_seq: number;
  unread: boolean;
  unsent: boolean;
};

export function ok(v: unknown, msg: string): asserts v {
  if (!v) throw new Error(msg);
}
export const text = (v: string, max: number, label: string, empty = false) => (
  ok(
    (empty || v.trim().length > 0) && bytes(v).length <= max,
    `invalid ${label}`,
  ),
  v
);
export const int = (n: number, min: number, max: number, field: string) => (
  ok(Number.isSafeInteger(n) && n >= min && n <= max, `invalid ${field}`),
  n
);
export const runtime = (v?: string) => (
  ok(
    v === undefined || /^[a-z][a-z0-9_-]{0,31}$/.test(v),
    "invalid agent_runtime",
  ),
  v ?? null
);
export const sha256 = async (v: string) =>
  Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", bytes(v))),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");

const sortKeys = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(sortKeys)
    : v && typeof v === "object"
      ? Object.fromEntries(
          Object.entries(v)
            .filter(([, x]) => x !== undefined)
            .sort(([a], [b]) => (a < b ? -1 : 1))
            .map(([k, x]) => [k, sortKeys(x)]),
        )
      : v;

export const all = <T extends SqlRow = SqlRow>(
  sql: SqlReader,
  q: string,
  ...a: Val[]
) => sql.exec<T>(q, ...a).toArray();
export const first = <T extends SqlRow = SqlRow>(
  sql: SqlReader,
  q: string,
  ...a: Val[]
) => all<T>(sql, q, ...a)[0];
export const head = (sql: SqlReader) =>
  sql.exec<{ seq: number | null }>("SELECT MAX(seq) AS seq FROM changes").one()
    .seq ?? 0;

export function log(
  sql: SqlReader,
  kind: string,
  rec: string,
  t: {
    project_id?: string | null;
    worktree_id?: string | null;
    id?: string | null;
  },
  content = false,
  at = Date.now(),
) {
  const vals: Val[] = [
    t.project_id ?? null,
    t.worktree_id ?? null,
    t.id ?? null,
    kind,
    rec,
    at,
  ];
  const { seq } = sql
    .exec<{ seq: number }>(
      "INSERT INTO changes(project_id,worktree_id,thread_id,kind,record_id,at) VALUES (?,?,?,?,?,?) RETURNING seq",
      ...vals,
    )
    .one();
  if (t.id)
    sql.exec(
      "UPDATE threads SET last_seq=?,content_seq=CASE WHEN ?=1 THEN ? ELSE content_seq END WHERE id=?",
      seq,
      content ? 1 : 0,
      seq,
      t.id,
    );
  return seq;
}

export async function write<I extends { readonly key: string }, R>(
  sql: Sql,
  op: string,
  input: I,
  apply: (tx: SqlReader, input: I) => R,
): Promise<R> {
  text(input.key, 160, "write key");
  const { key, ...body } = input,
    hash = await sha256(JSON.stringify([op, sortKeys(body)]));
  return sql.transaction((tx) => {
    const now = Date.now();
    tx.exec("DELETE FROM receipts WHERE expires_at<=?", now);
    const prior = first<{
      op: string;
      input_hash: string;
      result_json: string;
    }>(tx, "SELECT op,input_hash,result_json FROM receipts WHERE key=?", key);
    if (prior) {
      ok(
        prior.op === op && prior.input_hash === hash,
        "write key already used with different input",
      );
      return { result: JSON.parse(prior.result_json) as R };
    }
    const result = apply(tx, input);
    tx.exec(
      "INSERT INTO receipts VALUES (?,?,?,?,?)",
      key,
      op,
      hash,
      JSON.stringify(result),
      now + receiptRetentionMs,
    );
    return { result };
  }).result;
}

export function ensureCheckout(sql: SqlReader, c: CheckoutIn) {
  const repo = text(c.repo_key, 256, "repo_key"),
    wtKey = text(c.worktree_key, 256, "worktree_key");
  const name = text(c.name, 256, "checkout name"),
    wtName = text(c.worktree_name ?? name, 256, "worktree name"),
    now = Date.now();
  let pid = first<{ id: string }>(
    sql,
    "SELECT id FROM projects WHERE repo_key=?",
    repo,
  )?.id;
  if (!pid) {
    sql.exec(
      "INSERT INTO projects VALUES (?,?,?,?)",
      (pid = id()),
      repo,
      name,
      now,
    );
    log(sql, "project.created", pid, { project_id: pid }, false, now);
  }
  let wid = first<{ id: string }>(
    sql,
    "SELECT id FROM worktrees WHERE project_id=? AND worktree_key=?",
    pid,
    wtKey,
  )?.id;
  if (!wid) {
    sql.exec(
      "INSERT INTO worktrees VALUES (?,?,?,?,?)",
      (wid = id()),
      pid,
      wtKey,
      wtName,
      now,
    );
    log(
      sql,
      "worktree.created",
      wid,
      { project_id: pid, worktree_id: wid },
      false,
      now,
    );
  }
  return { project_id: pid, worktree_id: wid };
}

export function resolveScope(
  sql: SqlReader,
  i: Pick<
    In<"sync">,
    "scope" | "repo_key" | "worktree_key" | "project_id" | "worktree_id"
  >,
) {
  const hasW = Boolean(i.worktree_id || i.worktree_key),
    hasP = Boolean(i.project_id || i.repo_key);
  const kind = i.scope ?? (hasW ? "worktree" : hasP ? "project" : "all");
  ok(
    !(i.project_id && i.repo_key) && !(i.worktree_id && i.worktree_key),
    "conflicting scope identifiers",
  );
  if (kind === "all") {
    ok(!hasP && !hasW, "scope 'all' cannot include filters");
    return {
      kind,
      project: null as SqlRow | null,
      worktree: null as SqlRow | null,
      empty: false,
      args: [] as string[],
      where: () => "",
    };
  }
  let project: SqlRow | null = null,
    worktree: SqlRow | null = null;
  if (i.worktree_id) {
    ok(kind === "worktree", "invalid scope");
    worktree =
      first(sql, "SELECT * FROM worktrees WHERE id=?", i.worktree_id) ?? null;
    ok(
      worktree && (!i.project_id || worktree.project_id === i.project_id),
      "unknown worktree",
    );
    project = first(
      sql,
      "SELECT * FROM projects WHERE id=?",
      worktree.project_id as string,
    )!;
  } else {
    ok(
      hasP && (kind === "project" ? !hasW : Boolean(i.worktree_key)),
      "invalid scope filters",
    );
    project =
      first(
        sql,
        i.project_id
          ? "SELECT * FROM projects WHERE id=?"
          : "SELECT * FROM projects WHERE repo_key=?",
        (i.project_id ?? i.repo_key)!,
      ) ?? null;
    if (i.project_id) ok(project, "unknown project");
    if (kind === "worktree" && project)
      worktree =
        first(
          sql,
          "SELECT * FROM worktrees WHERE project_id=? AND worktree_key=?",
          project.id as string,
          i.worktree_key!,
        ) ?? null;
  }
  const empty = !project || (kind === "worktree" && !worktree);
  const args = empty
    ? []
    : kind === "project"
      ? [project!.id as string]
      : [project!.id as string, worktree!.id as string];
  return {
    kind,
    project,
    worktree,
    empty,
    args,
    where: (a: string) =>
      kind === "project"
        ? ` AND ${a}.project_id=?`
        : ` AND ${a}.project_id=? AND ${a}.worktree_id=?`,
  };
}

export function insertMessage(
  tx: SqlReader,
  t: { id: string; project_id: string; worktree_id: string | null },
  kind: "human" | "agent",
  label: string | null,
  body: string,
  replyTo: string | null = null,
  deliveryId: string | null = null,
  now = Date.now(),
) {
  const mid = id(),
    seq = log(tx, "message.created", mid, t, true, now);
  return tx
    .exec(
      "INSERT INTO messages(id,thread_id,seq,author_kind,author_label,body,reply_to_id,delivery_id,created_at) VALUES (?,?,?,?,?,?,?,?,?) RETURNING *",
      mid,
      t.id,
      seq,
      kind,
      label,
      body,
      replyTo,
      deliveryId,
      now,
    )
    .one();
}

export const threadSelect = `SELECT t.id,t.project_id,t.worktree_id,t.title,t.status,t.author_kind,t.author_label,
  t.seen_seq,t.last_seq,t.content_seq,t.origin_thread_id,t.created_at,
  (t.unread_override=1 OR EXISTS(SELECT 1 FROM changes c WHERE c.thread_id=t.id AND c.seq>t.seen_seq AND (
    c.kind='delivery.completed' OR (c.kind='thread.created' AND t.author_kind='agent')
    OR (c.kind='message.created' AND EXISTS(SELECT 1 FROM messages m WHERE m.id=c.record_id AND m.author_kind='agent'))))) AS unread,
  COALESCE((SELECT NOT EXISTS(SELECT 1 FROM deliveries d WHERE d.thread_id=t.id AND d.state<>'canceled' AND d.trigger_message_id=m.id)
    FROM messages m WHERE m.thread_id=t.id AND m.author_kind='human' ORDER BY m.seq DESC LIMIT 1),0) AS unsent,
  d.id AS delivery_id,d.state AS delivery_state,d.generation AS delivery_generation,d.mode AS delivery_mode,d.target_session AS delivery_target_session
  FROM threads t LEFT JOIN deliveries d ON d.thread_id=t.id AND d.state IN ('queued','sent','working')`;

export const mapThread = ({
  unread,
  unsent,
  delivery_id: did,
  delivery_state: st,
  delivery_generation: gen,
  delivery_mode: mode,
  delivery_target_session: ts,
  ...base
}: SqlRow) =>
  ({
    ...base,
    unread: unread === 1,
    unsent: unsent === 1,
    delivery: did
      ? { id: did, state: st, generation: gen, mode, target_session: ts }
      : null,
  }) as unknown as ThreadSummary;
export const queryThreads = (sql: SqlReader, clause: string, ...a: Val[]) =>
  all(sql, `${threadSelect} WHERE t.status<>'discarded'${clause}`, ...a).map(
    mapThread,
  );
export const getThread = (sql: SqlReader, tid: string) => {
  const t = queryThreads(sql, " AND t.id=?", tid)[0];
  ok(t, "unknown thread");
  return t;
};
export const readMessages = (sql: SqlReader, tid: string, snap?: number) =>
  all(
    sql,
    "SELECT * FROM messages WHERE thread_id=? AND (? IS NULL OR seq<=?) ORDER BY seq ASC",
    tid,
    snap ?? null,
    snap ?? null,
  );
