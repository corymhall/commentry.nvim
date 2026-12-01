import type { Sql, SqlReader, SqlRow } from "apps";

export const receiptRetentionMs = 30 * 24 * 60 * 60 * 1000;
const bytes = (s: string) => new TextEncoder().encode(s);
export const id = () => crypto.randomUUID();
export type Val = string | number | null;
export type CheckoutInput = {
  repo_key: string;
  worktree_key: string;
  name: string;
  worktree_name?: string;
};
export type ScopeInput = {
  scope?: "worktree" | "project" | "all";
  repo_key?: string;
  worktree_key?: string;
  project_id?: string;
  worktree_id?: string;
};
export type CaptureInput = {
  kind: "file" | "diff" | "text" | "quote";
  label: string;
  media_type?: string;
  encoding?: "text" | "base64";
  data: string;
  path?: string;
  first_line?: number;
  start_offset?: number;
  end_offset?: number;
  provenance?: Record<string, unknown>;
};
export type PreparedCapture = Awaited<
  ReturnType<typeof prepareCaptures>
>[number];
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
export function text(v: string, max: number, label: string, empty = false) {
  ok(
    (empty || v.trim().length > 0) && bytes(v).length <= max,
    `invalid ${label}`,
  );
  return v;
}
export function int(n: number, min: number, max: number, field: string) {
  ok(Number.isSafeInteger(n) && n >= min && n <= max, `invalid ${field}`);
  return n;
}
export function runtime(v?: string) {
  ok(
    v === undefined || /^[a-z][a-z0-9_-]{0,31}$/.test(v),
    "invalid agent_runtime",
  );
  return v ?? null;
}
export async function sha256(v: string) {
  const h = await crypto.subtle.digest("SHA-256", bytes(v));
  return Array.from(new Uint8Array(h), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}
function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === "object") {
    return Object.fromEntries(
      Object.entries(v)
        .filter(([, x]) => x !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([k, x]) => [k, sortKeys(x)]),
    );
  }
  return v;
}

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
  const q =
    "INSERT INTO changes(project_id,worktree_id,thread_id,kind,record_id,at) VALUES (?,?,?,?,?,?) RETURNING seq";
  const seq = sql
    .exec<{ seq: number }>(
      q,
      t.project_id ?? null,
      t.worktree_id ?? null,
      t.id ?? null,
      kind,
      rec,
      at,
    )
    .one().seq;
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

export async function write<I extends { key: string }, R>(
  sql: Sql,
  op: string,
  input: I,
  apply: (tx: SqlReader, input: I) => R,
): Promise<R> {
  text(input.key, 160, "write key");
  const { key, ...body } = input;
  const hash = await sha256(JSON.stringify([op, sortKeys(body)]));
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

export function ensureCheckout(sql: SqlReader, c: CheckoutInput) {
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

export function resolveScope(sql: SqlReader, i: ScopeInput) {
  const hasW = Boolean(i.worktree_id || i.worktree_key),
    hasP = Boolean(i.project_id || i.repo_key);
  const kind = i.scope ?? (hasW ? "worktree" : hasP ? "project" : "all");
  ok(
    !(i.project_id && i.repo_key) && !(i.worktree_id && i.worktree_key),
    "conflicting scope identifiers",
  );
  const loadP = () => {
    const p = i.project_id
      ? first(sql, "SELECT * FROM projects WHERE id=?", i.project_id)
      : first(sql, "SELECT * FROM projects WHERE repo_key=?", i.repo_key!);
    if (i.project_id) ok(p, "unknown project");
    return p ?? null;
  };
  let project: SqlRow | null = null,
    worktree: SqlRow | null = null;
  if (kind === "all")
    ok(
      !hasP && !hasW,
      "scope 'all' cannot include project or worktree filters",
    );
  else if (kind === "project") {
    ok(hasP && !hasW, "project scope requires project_id or repo_key");
    project = loadP();
  } else if (i.worktree_id) {
    worktree =
      first(sql, "SELECT * FROM worktrees WHERE id=?", i.worktree_id) ?? null;
    ok(
      worktree && (!i.project_id || worktree.project_id === i.project_id),
      "unknown worktree",
    );
    project = sql
      .exec("SELECT * FROM projects WHERE id=?", worktree.project_id as string)
      .one();
  } else {
    ok(
      Boolean(i.worktree_key) && hasP,
      "worktree scope requires worktree_id or worktree_key with repo_key/project_id",
    );
    project = loadP();
    worktree = project
      ? (first(
          sql,
          "SELECT * FROM worktrees WHERE project_id=? AND worktree_key=?",
          project.id as string,
          i.worktree_key!,
        ) ?? null)
      : null;
  }
  const empty =
    (kind === "project" && !project) ||
    (kind === "worktree" && (!project || !worktree));
  const args =
    empty || kind === "all"
      ? []
      : kind === "project"
        ? [project!.id as string]
        : [project!.id as string, worktree!.id as string];
  const where = (a: string) =>
    kind === "project"
      ? ` AND ${a}.project_id=?`
      : kind === "worktree"
        ? ` AND ${a}.project_id=? AND ${a}.worktree_id=?`
        : "";
  return { kind, project, worktree, empty, args, where };
}

export async function prepareCaptures(captures: readonly CaptureInput[] = []) {
  ok(captures.length <= 16, "expected at most 16 captures");
  return Promise.all(
    captures.map(async (c) => {
      const label = text(c.label, 512, "capture label"),
        encoding = c.encoding ?? "text";
      const media_type = text(
        c.media_type ?? (c.kind === "diff" ? "text/x-diff" : "text/plain"),
        128,
        "media_type",
      );
      ok(encoding === "text" || encoding === "base64", "unknown encoding");
      text(c.data, 262144, "capture data", true);
      if (encoding === "base64")
        ok(
          c.data.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(c.data),
          "invalid base64 data",
        );
      if (c.path !== undefined)
        ok(
          text(c.path, 2048, "capture path") &&
            !/^[\\/]|[\\:\x00-\x1f]/.test(c.path) &&
            !c.path.split("/").includes(".."),
          "invalid relative capture path",
        );
      if (c.first_line !== undefined)
        int(c.first_line, 1, Number.MAX_SAFE_INTEGER, "first_line");
      ok(
        (c.start_offset === undefined) === (c.end_offset === undefined),
        "capture offset range requires both offsets",
      );
      if (c.start_offset !== undefined) {
        ok(encoding === "text", "offset range requires text encoding");
        const len = Array.from(c.data).length;
        int(c.start_offset, 0, len - 1, "start_offset");
        int(c.end_offset!, c.start_offset + 1, len, "end_offset");
      }
      const provenance_json = c.provenance
        ? text(JSON.stringify(c.provenance), 4096, "provenance")
        : null;
      return {
        ...c,
        label,
        media_type,
        encoding,
        digest: await sha256(`${encoding}\0${c.data}`),
        provenance_json,
      };
    }),
  );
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
  const q =
    "INSERT INTO messages(id,thread_id,seq,author_kind,author_label,body,reply_to_id,delivery_id,created_at) VALUES (?,?,?,?,?,?,?,?,?) RETURNING *";
  return tx
    .exec(q, mid, t.id, seq, kind, label, body, replyTo, deliveryId, now)
    .one();
}

export function insertCaptures(
  tx: SqlReader,
  t: { id: string; project_id: string; worktree_id: string | null },
  caps: readonly PreparedCapture[],
  now: number,
) {
  return caps.map((c) => {
    tx.exec(
      "INSERT INTO blobs VALUES (?,?,?) ON CONFLICT(digest) DO NOTHING",
      c.digest,
      c.encoding,
      c.data,
    );
    const cid = id(),
      seq = log(tx, "capture.created", cid, t, true, now);
    tx.exec(
      "INSERT INTO captures VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
      cid,
      t.id,
      c.kind,
      c.label,
      c.media_type,
      c.digest,
      c.path ?? null,
      c.first_line ?? null,
      c.start_offset ?? null,
      c.end_offset ?? null,
      c.provenance_json,
      seq,
      now,
    );
    return cid;
  });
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

export const captureCols =
  "c.id,c.thread_id,c.kind,c.label,c.media_type,c.digest,b.encoding,b.data,c.path,c.first_line,c.start_offset,c.end_offset,c.provenance_json,c.seq,c.created_at";

export function mapThread(r: SqlRow): ThreadSummary {
  const {
    unread,
    unsent,
    delivery_id: did,
    delivery_state: st,
    delivery_generation: gen,
    delivery_mode: mode,
    delivery_target_session: ts,
    ...base
  } = r;
  return {
    ...base,
    unread: unread === 1,
    unsent: unsent === 1,
    delivery: did
      ? { id: did, state: st, generation: gen, mode, target_session: ts }
      : null,
  } as unknown as ThreadSummary;
}
export const queryThreads = (sql: SqlReader, clause: string, ...a: Val[]) =>
  all(sql, `${threadSelect} WHERE t.status<>'discarded'${clause}`, ...a).map(
    mapThread,
  );
export function getThread(sql: SqlReader, tid: string) {
  const t = queryThreads(sql, " AND t.id=?", tid)[0];
  ok(t, "unknown thread");
  return t;
}
export const readMessages = (sql: SqlReader, tid: string, snap?: number) =>
  all(
    sql,
    "SELECT * FROM messages WHERE thread_id=? AND (? IS NULL OR seq<=?) ORDER BY seq ASC",
    tid,
    snap ?? null,
    snap ?? null,
  );
export const mapCapture = ({ provenance_json, ...rest }: SqlRow) => ({
  ...rest,
  provenance:
    typeof provenance_json === "string" ? JSON.parse(provenance_json) : null,
});
export const readCaptures = (sql: SqlReader, tid: string, snap?: number) =>
  all(
    sql,
    `SELECT ${captureCols} FROM captures c JOIN blobs b ON b.digest=c.digest WHERE c.thread_id=? AND (? IS NULL OR c.seq<=?) ORDER BY c.seq ASC`,
    tid,
    snap ?? null,
    snap ?? null,
  ).map(mapCapture);
