import type { Sql, SqlReader } from "apps";

export type Value = string | number | null;
export type Row = Record<string, Value>;
export type Scope = {
  sql: SqlReader;
  workspace: string;
  actor: string;
  role: string;
};
export type Thread = {
  id: string;
  title: string;
  project_id: string | null;
  worktree_id: string | null;
  actor_id: string;
  agent: string | null;
  resolved: number;
  last_change: number;
  draft_state: string;
};
export type ThreadSummary = Omit<Thread, "draft_state"> & {
  content_change: number;
  pending: number;
  unread: number;
  unsent: number;
  delivery: string | null;
  delivery_attempt_id: string | null;
  delivery_expires_in_ms: number | null;
};
export type RequestRow = {
  id: string;
  thread_id: string;
  actor_id: string;
  instructions: string;
  trigger_revision_id: string | null;
  recipient_actor_id: string | null;
  recipient_session_id: string | null;
  mode: string;
  state: string;
  context_cursor: number;
  created_seq: number;
  generation: number;
  route_seq: number;
  result_message_id: string | null;
};
export type Attempt = {
  id: string;
  request_id: string;
  actor_id: string;
  session_id: string | null;
  generation: number;
  expires_at: number;
  received_at: number | null;
  status: string;
};
export type Message = {
  id: string;
  thread_id: string;
  actor_id: string;
  reply_to: string | null;
  position: number;
  revision_id: string;
  revision_cursor: number;
  body: string;
  at: number;
  agent: string | null;
};
export type Anchor = {
  id: string;
  revision_id: string | null;
  version_id: string | null;
  start: number | null;
  end: number | null;
};
export type Page = { after?: number; limit?: number };
export type AnchorInput = {
  revision_id?: string;
  version_id?: string;
  start?: number;
  end?: number;
};
export type MessageInput = {
  body: string;
  reply_to?: string;
  anchors?: readonly string[];
};
export type Checkout = {
  repository_key: string;
  worktree_key: string;
  name: string;
};
export type Catalog = "projects" | "repositories" | "collections";
export type TargetKey = { project_id: string; checkout_key: string };
export type RuntimeTarget = {
  id: string;
  harness: string;
  name?: string;
  rex_session: string;
  rex_block: string;
};

const toBytes = (text: string) => new TextEncoder().encode(text);
export const identifier = () => crypto.randomUUID();
export const emptyClaimRetryMs = 60_000;
export const receiptRetentionMs = 30 * 24 * 60 * 60 * 1000;

export function requireThat(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

export function boundedText(
  value: string,
  max: number,
  label: string,
  empty = false,
) {
  requireThat(
    (empty || value.trim().length > 0) && toBytes(value).length <= max,
    `invalid ${label}: expected at most ${max} UTF-8 bytes`,
  );
}

export function integer(n: number, min: number, max: number, field: string) {
  requireThat(
    Number.isSafeInteger(n) && n >= min && n <= max,
    `invalid ${field}`,
  );
  return n;
}

export function after(page: Page) {
  return integer(page.after ?? 0, 0, Number.MAX_SAFE_INTEGER, "after");
}

export function limit(page: Page, max: number) {
  return integer(page.limit ?? Math.min(max, 20), 1, max, "limit");
}

export const asNull = <T extends string | number>(x?: T) => x ?? null;

export function pageResult<T>(
  rows: T[],
  size: number,
  cursor: (row: T) => number,
  previous: number,
) {
  const items = rows.slice(0, size);
  return {
    items,
    cursor: items.length ? cursor(items[items.length - 1]!) : previous,
    has_more: rows.length > size,
  };
}

export async function digest(value: string) {
  const hash = await crypto.subtle.digest("SHA-256", toBytes(value));
  return Array.from(new Uint8Array(hash), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, ordered(v)]),
    );
  return value;
}

export function fingerprint(value: string) {
  requireThat(
    /^[a-f0-9]{64}$/.test(value),
    "expected a lowercase SHA-256 fingerprint",
  );
  return value;
}

export function distinctIds(ids: readonly string[] = [], label = "anchors") {
  requireThat(
    ids.length <= 16 && new Set(ids).size === ids.length,
    `expected at most 16 distinct ${label}`,
  );
  return ids;
}

export function agentRuntime(value?: string) {
  requireThat(
    value === undefined || /^[a-z][a-z0-9_-]{0,31}$/.test(value),
    "invalid agent_runtime: expected a lowercase harness slug (e.g. pi or codex)",
  );
  return asNull(value);
}

export function scope(
  sql: SqlReader,
  workspace: string,
  identities: readonly string[],
  identity?: string,
): Scope {
  requireThat(
    !identity || identities.includes(identity),
    "identity is not connected",
  );
  const rows = sql
    .exec<{ id: string; role: string }>(
      "SELECT id,role FROM v2_members WHERE workspace_id=? AND active=1 AND fingerprint IN (SELECT value FROM json_each(?))",
      workspace,
      JSON.stringify(identity ? [identity] : identities),
    )
    .toArray();
  requireThat(
    rows.length > 0,
    "workspace is unavailable to the connected identity",
  );
  requireThat(
    rows.length === 1,
    "select the identity to use in this workspace",
  );
  return { sql, workspace, actor: rows[0]!.id, role: rows[0]!.role };
}

function replay<T>(
  receipt: { input_hash: string; result: string } | undefined,
  hash: string,
): T | undefined {
  if (!receipt) return undefined;
  requireThat(
    receipt.input_hash === hash,
    "write key already used with different input",
  );
  return JSON.parse(receipt.result) as T;
}

export async function bootstrap(
  sql: Sql,
  identities: readonly string[],
  input: {
    identity?: string;
    key: string;
    name: string;
    actor_name: string;
  },
) {
  const selected =
    input.identity ?? (identities.length === 1 ? identities[0] : undefined);
  requireThat(
    selected && identities.includes(selected),
    "connect or select a Commentry identity",
  );
  boundedText(input.key, 160, "write key");
  boundedText(input.name, 256, "workspace name");
  boundedText(input.actor_name, 256, "actor name");
  const hash = await digest(JSON.stringify([input.name, input.actor_name]));
  return sql.transaction((tx) => {
    const prior = tx
      .exec<{ input_hash: string; result: string }>(
        "SELECT input_hash,result FROM v2_bootstraps WHERE fingerprint=? AND key=?",
        selected,
        input.key,
      )
      .toArray()[0];
    const existing = replay<{ workspace: string; actor_id: string }>(
      prior,
      hash,
    );
    if (existing) return existing;
    const workspace = identifier(),
      actor_id = identifier();
    tx.exec("INSERT INTO v2_workspaces VALUES (?,?)", workspace, input.name);
    tx.exec(
      "INSERT INTO v2_members(workspace_id,id,fingerprint,name,kind,role) VALUES (?,?,?,?,?,?)",
      workspace,
      actor_id,
      selected,
      input.actor_name,
      "person",
      "owner",
    );
    const result = { workspace, actor_id };
    change(
      { sql: tx, workspace, actor: actor_id },
      "workspace.created",
      workspace,
    );
    tx.exec(
      "INSERT INTO v2_bootstraps VALUES (?,?,?,?)",
      selected,
      input.key,
      hash,
      JSON.stringify(result),
    );
    return result;
  });
}

export async function write<
  I extends { workspace: string; key: string; identity?: string },
  R,
>(
  sql: Sql,
  identities: readonly string[],
  operation: string,
  input: I,
  apply: (ctx: Scope, input: I) => R,
  emptyClaim?: (result: R) => boolean,
): Promise<R> {
  boundedText(input.key, 160, "write key");
  const { key, identity, workspace, ...body } = input;
  const hash = await digest(JSON.stringify([operation, ordered(body)]));
  // All state, feed items and the receipt share one host-owned synchronous transaction.
  return sql.transaction((tx) => {
    const ctx = scope(tx, workspace, identities, identity);
    const now = Date.now();
    const receiptKey = [workspace, ctx.actor, key] as const;
    tx.exec(
      "DELETE FROM v2_receipts WHERE expires_at IS NOT NULL AND expires_at<=?",
      now,
    );
    if (emptyClaim) {
      tx.exec("DELETE FROM v2_empty_claim_receipts WHERE expires_at<=?", now);
    }
    const prior = tx
      .exec<{ input_hash: string; result: string }>(
        `SELECT input_hash,result FROM v2_receipts
         WHERE (workspace_id,actor_id,key)=(?,?,?) AND (expires_at IS NULL OR expires_at>?)
         UNION ALL
         SELECT input_hash,result FROM v2_empty_claim_receipts
         WHERE (workspace_id,actor_id,key)=(?,?,?) AND expires_at>?`,
        ...receiptKey,
        now,
        ...receiptKey,
        now,
      )
      .toArray()[0];
    const existing = replay<R>(prior, hash);
    if (existing !== undefined) return { result: existing };
    const result = apply(ctx, input);
    const receipt = [...receiptKey, hash, JSON.stringify(result)] as const;
    if (emptyClaim?.(result)) {
      tx.exec(
        `INSERT INTO v2_empty_claim_receipts (workspace_id,actor_id,key,input_hash,result,expires_at)
         VALUES (?,?,?,?,?,?)`,
        ...receipt,
        now + emptyClaimRetryMs,
      );
    } else {
      tx.exec(
        `INSERT INTO v2_receipts (workspace_id,actor_id,key,input_hash,result,expires_at)
         VALUES (?,?,?,?,?,?)`,
        ...receipt,
        now + receiptRetentionMs,
      );
    }
    return { result };
  }).result;
}

export function row<T extends Row>(
  ctx: Pick<Scope, "sql" | "workspace">,
  table: string,
  id: string,
): T {
  const result = ctx.sql
    .exec<T>(
      `SELECT * FROM v2_${table} WHERE workspace_id=? AND id=?`,
      ctx.workspace,
      id,
    )
    .toArray()[0];
  requireThat(result, `unknown ${table} record`);
  return result;
}

export function visibleThread(ctx: Scope, id: string) {
  const thread = row<Thread>(ctx, "threads", id);
  requireThat(thread.draft_state !== "discarded", "unknown threads record");
  return thread;
}

export function change(
  ctx: Pick<Scope, "sql" | "workspace" | "actor">,
  kind: string,
  id: string,
  thread?: string,
  attention = false,
) {
  const seq = ctx.sql
    .exec<{ seq: number }>(
      "INSERT INTO v2_changes(workspace_id,actor_id,kind,record_id,thread_id,attention,at) VALUES (?,?,?,?,?,?,?) RETURNING seq",
      ctx.workspace,
      ctx.actor,
      kind,
      id,
      asNull(thread),
      Number(attention),
      Date.now(),
    )
    .one().seq;
  if (thread)
    ctx.sql.exec(
      "UPDATE v2_threads SET last_change=? WHERE workspace_id=? AND id=?",
      seq,
      ctx.workspace,
      thread,
    );
  return seq;
}

export function head(ctx: Scope) {
  return ctx.sql
    .exec<{ seq: number }>(
      "SELECT coalesce(max(seq),0) AS seq FROM v2_changes WHERE workspace_id=?",
      ctx.workspace,
    )
    .one().seq;
}

export function feed(ctx: Scope, input: Page) {
  const size = limit(input, 100),
    previous = after(input);
  const items = ctx.sql
    .exec<Row & { seq: number }>(
      `SELECT c.seq,c.actor_id,c.kind,c.record_id,c.thread_id,c.at,
              CASE WHEN c.kind GLOB 'request.*' THEN c.record_id ELSE a.request_id END AS request_id
         FROM v2_changes c LEFT JOIN v2_attempts a
           ON c.kind GLOB 'attempt.*' AND (a.workspace_id,a.id)=(c.workspace_id,c.record_id)
        WHERE c.workspace_id=? AND c.seq>? ORDER BY c.seq LIMIT ?`,
      ctx.workspace,
      previous,
      size + 1,
    )
    .toArray();
  return pageResult(items, size, (x) => x.seq, previous);
}

export function memberAdd(
  ctx: Scope,
  input: { fingerprint: string; name: string; kind: string; role: string },
) {
  requireThat(ctx.role === "owner", "workspace owner required");
  const id = identifier();
  boundedText(input.name, 256, "actor name");
  const member = ctx.sql
    .exec<{ id: string }>(
      `INSERT INTO v2_members(workspace_id,id,fingerprint,name,kind,role) VALUES (?,?,?,?,?,?)
     ON CONFLICT(workspace_id,fingerprint) DO UPDATE SET active=1, name=excluded.name, kind=excluded.kind, role=excluded.role
     WHERE active=0 RETURNING id`,
      ctx.workspace,
      id,
      fingerprint(input.fingerprint),
      input.name,
      input.kind,
      input.role,
    )
    .toArray()[0];
  requireThat(member, "membership is already active");
  return { id: member.id, cursor: change(ctx, "member.added", member.id) };
}

export function memberRemove(ctx: Scope, id: string) {
  requireThat(
    ctx.role === "owner" && id !== ctx.actor,
    "workspace owner must remove another member",
  );
  row(ctx, "members", id);
  const removed = ctx.sql
    .exec(
      "UPDATE v2_members SET active=0 WHERE workspace_id=? AND id=? AND active=1 RETURNING id",
      ctx.workspace,
      id,
    )
    .toArray().length;
  return { cursor: removed ? change(ctx, "member.removed", id) : head(ctx) };
}

export function recoverMembership(
  sql: Sql,
  grant: {
    workspace: string;
    actor_id: string;
    previous_fingerprint: string;
    replacement_fingerprint: string;
  },
  identities: readonly string[],
) {
  const { workspace, actor_id, previous_fingerprint, replacement_fingerprint } =
    grant;
  const previous = fingerprint(previous_fingerprint);
  const replacement = fingerprint(replacement_fingerprint);
  requireThat(
    previous !== replacement && identities.includes(replacement),
    "membership recovery is not authorized for the connected identity",
  );
  return sql.transaction((tx) => {
    const ctx = { sql: tx, workspace, actor: actor_id };
    const member = row<{ fingerprint: string; active: number }>(
      ctx,
      "members",
      actor_id,
    );
    requireThat(member.active === 1, "membership is inactive");
    const recovery = [workspace, actor_id, previous, replacement] as const;
    const prior = tx
      .exec<{ seq: number }>(
        `SELECT seq FROM v2_membership_recoveries
          WHERE (workspace_id,actor_id,previous_fingerprint,replacement_fingerprint)=(?,?,?,?)`,
        ...recovery,
      )
      .toArray()[0];
    if (prior) {
      requireThat(member.fingerprint === replacement, "recovery already used");
      return { id: actor_id, cursor: prior.seq };
    }
    requireThat(member.fingerprint === previous, "membership has changed");
    requireThat(
      tx
        .exec(
          "SELECT 1 FROM v2_members WHERE workspace_id=? AND fingerprint=?",
          workspace,
          replacement,
        )
        .toArray().length === 0,
      "replacement identity already has a workspace membership",
    );
    // The actor ID carries authorship, read positions and write receipts across recovery.
    tx.exec(
      "UPDATE v2_members SET fingerprint=? WHERE workspace_id=? AND id=?",
      replacement,
      workspace,
      actor_id,
    );
    const cursor = change(ctx, "member.recovered", actor_id);
    tx.exec(
      `INSERT INTO v2_membership_recoveries
         (workspace_id,actor_id,previous_fingerprint,replacement_fingerprint,seq) VALUES (?,?,?,?,?)`,
      ...recovery,
      cursor,
    );
    return { id: actor_id, cursor };
  });
}

export function memberList(
  ctx: Scope,
  input: { after_id?: string; limit?: number },
) {
  const size = limit(input, 100);
  const items = ctx.sql
    .exec<Row & { id: string }>(
      "SELECT id,name,kind,role,active FROM v2_members WHERE workspace_id=? AND id>? ORDER BY id LIMIT ?",
      ctx.workspace,
      input.after_id ?? "",
      size + 1,
    )
    .toArray();
  return {
    items: items.slice(0, size),
    next: items.length > size ? items[size - 1]!.id : null,
  };
}

export function catalogCreate(
  ctx: Scope,
  table: Catalog,
  input: { name: string; url?: string },
) {
  const id = identifier();
  boundedText(input.name, 256, "name");
  if (input.url !== undefined) boundedText(input.url, 2048, "URL");
  if (table === "repositories") {
    ctx.sql.exec(
      "INSERT INTO v2_repositories VALUES (?,?,?,?)",
      ctx.workspace,
      id,
      input.name,
      asNull(input.url),
    );
  } else {
    ctx.sql.exec(
      `INSERT INTO v2_${table} VALUES (?,?,?)`,
      ctx.workspace,
      id,
      input.name,
    );
  }
  return { id, cursor: change(ctx, `${table}.created`, id) };
}

export function catalogList(
  ctx: Scope,
  table: Catalog,
  input: { after_id?: string; limit?: number },
) {
  const size = limit(input, 100);
  const items = ctx.sql
    .exec<Row & { id: string }>(
      `SELECT id,name${table === "repositories" ? ",url" : ""} FROM v2_${table} WHERE workspace_id=? AND id>? ORDER BY id LIMIT ?`,
      ctx.workspace,
      input.after_id ?? "",
      size + 1,
    )
    .toArray();
  return {
    items: items.slice(0, size),
    next: items.length > size ? items[size - 1]!.id : null,
  };
}

function targetKey(ctx: Scope, input: TargetKey) {
  row(ctx, "projects", input.project_id);
  fingerprint(input.checkout_key);
  return [
    ctx.workspace,
    input.project_id,
    ctx.actor,
    input.checkout_key,
  ] as const;
}

export function runtimeTarget(ctx: Scope, input: TargetKey) {
  const saved = ctx.sql
    .exec<{ target: string }>(
      `SELECT target FROM v2_runtime_targets
     WHERE (workspace_id,project_id,actor_id,checkout_key)=(?,?,?,?)`,
      ...targetKey(ctx, input),
    )
    .toArray()[0];
  return saved ? { target: JSON.parse(saved.target) as RuntimeTarget } : {};
}

export function replaceRuntimeTarget(
  ctx: Scope,
  input: TargetKey & { expected?: string; target?: RuntimeTarget },
) {
  const key = targetKey(ctx, input);
  const { target } = runtimeTarget(ctx, input);
  requireThat(
    target?.id === input.expected,
    "selected runtime changed; inspect it before replacing it",
  );
  if (!input.target) {
    ctx.sql.exec(
      `DELETE FROM v2_runtime_targets WHERE (workspace_id,project_id,actor_id,checkout_key)=(?,?,?,?)`,
      ...key,
    );
  } else {
    for (const value of Object.values(input.target))
      boundedText(value, 512, "runtime target field");
    ctx.sql.exec(
      `INSERT INTO v2_runtime_targets VALUES (?,?,?,?,?)
     ON CONFLICT(workspace_id,project_id,actor_id,checkout_key) DO UPDATE SET target=excluded.target`,
      ...key,
      JSON.stringify(input.target),
    );
  }
  return { cursor: change(ctx, "runtime_target.updated", input.checkout_key) };
}

export function registerSession(
  ctx: Scope,
  input: { runtime: string; host: string; external_id: string },
) {
  for (const field of ["runtime", "host", "external_id"] as const)
    boundedText(input[field], 256, field);
  const existing = ctx.sql
    .exec<{ id: string }>(
      "SELECT id FROM v2_sessions WHERE workspace_id=? AND actor_id=? AND runtime=? AND host=? AND external_id=?",
      ctx.workspace,
      ctx.actor,
      input.runtime,
      input.host,
      input.external_id,
    )
    .toArray()[0];
  if (existing) return { id: existing.id, cursor: head(ctx) };
  const id = identifier();
  ctx.sql.exec(
    "INSERT INTO v2_sessions VALUES (?,?,?,?,?,?)",
    ctx.workspace,
    id,
    ctx.actor,
    input.runtime,
    input.host,
    input.external_id,
  );
  return { id, cursor: change(ctx, "session.registered", id) };
}

export function bindings(
  ctx: Scope,
  input: { thread_id: string; after_id?: string; limit?: number },
) {
  row(ctx, "threads", input.thread_id);
  const size = limit(input, 50);
  const items = ctx.sql
    .exec<Row & { id: string }>(
      `SELECT s.id,s.actor_id,s.runtime,s.host,s.external_id FROM v2_thread_sessions b JOIN v2_sessions s
       ON (s.workspace_id,s.id)=(b.workspace_id,b.session_id)
     WHERE b.workspace_id=? AND b.thread_id=? AND s.id>? ORDER BY s.id LIMIT ?`,
      ctx.workspace,
      input.thread_id,
      input.after_id ?? "",
      size + 1,
    )
    .toArray();
  return {
    items: items.slice(0, size),
    next: items.length > size ? items[size - 1]!.id : null,
  };
}

export function bindSession(
  ctx: Scope,
  input: { thread_id: string; session_id: string; present: boolean },
) {
  row(ctx, "threads", input.thread_id);
  row(ctx, "sessions", input.session_id);
  return membership(
    ctx,
    "thread_sessions",
    "session_id",
    input.thread_id,
    input.session_id,
    input.present,
  );
}

export function collect(
  ctx: Scope,
  input: { thread_id: string; collection_id: string; present: boolean },
) {
  row(ctx, "threads", input.thread_id);
  row(ctx, "collections", input.collection_id);
  return membership(
    ctx,
    "collection_threads",
    "collection_id",
    input.thread_id,
    input.collection_id,
    input.present,
  );
}

function membership(
  ctx: Scope,
  table: "thread_sessions" | "collection_threads",
  field: "session_id" | "collection_id",
  thread: string,
  value: string,
  present: boolean,
) {
  const rows = ctx.sql
    .exec(
      present
        ? `INSERT INTO v2_${table}(workspace_id,thread_id,${field}) VALUES (?,?,?) ON CONFLICT DO NOTHING RETURNING thread_id`
        : `DELETE FROM v2_${table} WHERE workspace_id=? AND thread_id=? AND ${field}=? RETURNING thread_id`,
      ctx.workspace,
      thread,
      value,
    )
    .toArray();
  return {
    cursor: rows.length
      ? change(ctx, `${table}.${present ? "added" : "removed"}`, value, thread)
      : head(ctx),
  };
}

export function checkoutLookup(
  ctx: Scope,
  input: Pick<Checkout, "repository_key" | "worktree_key">,
) {
  fingerprint(input.repository_key);
  fingerprint(input.worktree_key);
  return (
    ctx.sql
      .exec<{ project_id: string; worktree_id: string | null }>(
        `SELECT p.project_id,w.id AS worktree_id FROM v2_repo_projects p
     LEFT JOIN v2_worktrees w ON (w.workspace_id,w.project_id,w.id)=(p.workspace_id,p.project_id,?)
     WHERE (p.workspace_id,p.repository_key)=(?,?)`,
        input.worktree_key,
        ctx.workspace,
        input.repository_key,
      )
      .toArray()[0] ?? { project_id: null, worktree_id: null }
  );
}

export function registerCheckout(ctx: Scope, input: Checkout) {
  const known = checkoutLookup(ctx, input);
  boundedText(input.name, 256, "repository name");
  const project = known.project_id ?? catalogCreate(ctx, "projects", input).id;
  if (!known.project_id) {
    ctx.sql.exec(
      "INSERT INTO v2_repo_projects VALUES (?,?,?)",
      ctx.workspace,
      input.repository_key,
      project,
    );
  }
  if (!known.worktree_id) {
    ctx.sql.exec(
      "INSERT INTO v2_worktrees VALUES (?,?,?)",
      ctx.workspace,
      project,
      input.worktree_key,
    );
    change(ctx, "worktree.registered", input.worktree_key);
  }
  return { project_id: project, worktree_id: input.worktree_key };
}
