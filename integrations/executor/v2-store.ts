import type { Sql, SqlReader } from "apps";

type Value = string | number | null;
type Row = Record<string, Value>;
export type Scope = {
  sql: SqlReader;
  workspace: string;
  actor: string;
  role: string;
};
type Thread = {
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
type ThreadSummary = Omit<Thread, "draft_state"> & {
  content_change: number;
  pending: number;
  unread: number;
  unsent: number;
  delivery: string | null;
  delivery_attempt_id: string | null;
  delivery_expires_in_ms: number | null;
};
type RequestRow = {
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
type Attempt = {
  id: string;
  request_id: string;
  actor_id: string;
  session_id: string | null;
  generation: number;
  expires_at: number;
  received_at: number | null;
  status: string;
};
type Message = {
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
type Anchor = {
  id: string;
  revision_id: string | null;
  version_id: string | null;
  start: number | null;
  end: number | null;
};
type Page = { after?: number; limit?: number };
type AnchorInput = {
  revision_id?: string;
  version_id?: string;
  start?: number;
  end?: number;
};
type MessageInput = {
  body: string;
  reply_to?: string;
  anchors?: readonly string[];
};
const toBytes = (text: string) => new TextEncoder().encode(text);
const identifier = () => crypto.randomUUID();
const emptyClaimRetryMs = 60_000;

export function requireThat(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

function boundedText(value: string, max: number, label: string, empty = false) {
  requireThat(
    (empty || value.trim().length > 0) && toBytes(value).length <= max,
    `invalid ${label}: expected at most ${max} UTF-8 bytes`,
  );
}
function integer(n: number, min: number, max: number, field: string) {
  requireThat(
    Number.isSafeInteger(n) && n >= min && n <= max,
    `invalid ${field}`,
  );
  return n;
}
function after(page: Page) {
  return integer(page.after ?? 0, 0, Number.MAX_SAFE_INTEGER, "after");
}
function limit(page: Page, max: number) {
  return integer(page.limit ?? Math.min(max, 20), 1, max, "limit");
}

const asNull = <T extends string | number>(x?: T) => x ?? null;

function pageResult<T>(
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

function fingerprint(value: string) {
  requireThat(
    /^[a-f0-9]{64}$/.test(value),
    "expected a lowercase SHA-256 fingerprint",
  );
  return value;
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
    if (emptyClaim) {
      tx.exec("DELETE FROM v2_empty_claim_receipts WHERE expires_at<=?", now);
    }
    const prior = tx
      .exec<{ input_hash: string; result: string }>(
        `SELECT input_hash,result FROM v2_receipts WHERE (workspace_id,actor_id,key)=(?,?,?)
         UNION ALL
         SELECT input_hash,result FROM v2_empty_claim_receipts
         WHERE (workspace_id,actor_id,key)=(?,?,?) AND expires_at>?`,
        ...receiptKey,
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
        "INSERT INTO v2_receipts (workspace_id,actor_id,key,input_hash,result) VALUES (?,?,?,?,?)",
        ...receipt,
      );
    }
    return { result };
  }).result;
}

function row<T extends Row>(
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

function visibleThread(ctx: Scope, id: string) {
  const thread = row<Thread>(ctx, "threads", id);
  requireThat(thread.draft_state !== "discarded", "unknown threads record");
  return thread;
}

function change(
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

function head(ctx: Scope) {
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

type Catalog = "projects" | "repositories" | "collections";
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

type TargetKey = { project_id: string; checkout_key: string };
type RuntimeTarget = {
  id: string;
  harness: string;
  name?: string;
  rex_session: string;
  rex_block: string;
};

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

type Checkout = { repository_key: string; worktree_key: string; name: string };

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

function registerCheckout(ctx: Scope, input: Checkout) {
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

function agentRuntime(value?: string) {
  requireThat(
    value === undefined || /^[a-z][a-z0-9_-]{0,31}$/.test(value),
    "invalid agent_runtime: expected a lowercase harness slug (e.g. pi or codex)",
  );
  return asNull(value);
}

type ThreadInput = {
  title: string;
  project_id?: string;
  checkout?: Checkout;
  origin?: { thread_id: string; anchor_id?: string };
  message?: MessageInput;
  anchors?: readonly string[];
  collection_ids?: readonly string[];
  pending?: boolean;
  agent_runtime?: string;
};
export function threadCreate(ctx: Scope, input: ThreadInput) {
  const agent = agentRuntime(input.agent_runtime);
  boundedText(input.title, 512, "title");
  if (input.pending)
    requireThat(input.message, "a pending draft needs a message");
  requireThat(
    !(input.checkout && input.project_id),
    "choose a checkout or an explicit project",
  );
  if (input.project_id) row(ctx, "projects", input.project_id);
  const checkout = input.checkout && registerCheckout(ctx, input.checkout);
  const id = identifier();
  ctx.sql.exec(
    "INSERT INTO v2_threads(workspace_id,id,project_id,worktree_id,actor_id,title,last_change,agent_runtime) VALUES (?,?,?,?,?,?,0,?)",
    ctx.workspace,
    id,
    asNull(checkout?.project_id ?? input.project_id),
    asNull(checkout?.worktree_id),
    ctx.actor,
    input.title,
    agent,
  );
  change(ctx, "thread.created", id, id, true);
  if (input.origin)
    linkThread(ctx, {
      thread_id: id,
      related_id: input.origin.thread_id,
      kind: "derived_from",
      anchor_id: input.origin.anchor_id,
    });
  for (const anchor_id of distinctIds(input.anchors))
    attachThread(ctx, { thread_id: id, anchor_id });
  for (const collection_id of distinctIds(input.collection_ids, "collections"))
    collect(ctx, { thread_id: id, collection_id, present: true });
  if (input.message) post(ctx, id, input.message, input.agent_runtime);
  if (input.pending)
    ctx.sql.exec(
      "UPDATE v2_threads SET draft_state='pending' WHERE workspace_id=? AND id=?",
      ctx.workspace,
      id,
    );
  return { id, cursor: head(ctx), ...checkout };
}

function draftMessage(ctx: Scope, thread: string, expected?: string) {
  const draft = visibleThread(ctx, thread);
  requireThat(
    draft.draft_state === "pending" && draft.actor_id === ctx.actor,
    "only the author can change an unsent draft",
  );
  const initial = ctx.sql
    .exec<{ id: string }>(
      "SELECT id FROM v2_messages WHERE workspace_id=? AND thread_id=? ORDER BY position LIMIT 1",
      ctx.workspace,
      thread,
    )
    .one();
  const message = messageGet(ctx, initial.id);
  requireThat(
    expected === message.revision_id,
    "draft revision has changed; refresh before continuing",
  );
  return message;
}

export function editDraft(
  ctx: Scope,
  input: {
    thread_id: string;
    expected_revision: string;
    title: string;
    body: string;
  },
) {
  const message = draftMessage(ctx, input.thread_id, input.expected_revision);
  boundedText(input.title, 512, "title");
  const result = edit(ctx, { ...input, message_id: message.id }, true);
  ctx.sql.exec(
    "UPDATE v2_threads SET title=? WHERE workspace_id=? AND id=?",
    input.title,
    ctx.workspace,
    input.thread_id,
  );
  return result;
}

export function discardDraft(
  ctx: Scope,
  input: { thread_id: string; expected_revision: string },
) {
  draftMessage(ctx, input.thread_id, input.expected_revision);
  ctx.sql.exec(
    "UPDATE v2_threads SET draft_state='discarded' WHERE workspace_id=? AND id=?",
    ctx.workspace,
    input.thread_id,
  );
  return {
    cursor: change(ctx, "thread.discarded", input.thread_id, input.thread_id),
  };
}

export function publish(
  ctx: Scope,
  input: {
    agent_runtime?: string;
    items: readonly (ThreadInput & { item_key: string })[];
  },
) {
  requireThat(
    input.items.length >= 1 && input.items.length <= 25,
    "publish requires 1 to 25 items",
  );
  requireThat(
    new Set(input.items.map((item) => item.item_key)).size ===
      input.items.length,
    "duplicate publication item key",
  );
  const items = input.items.map((item) => {
    boundedText(item.item_key, 160, "item key");
    return {
      item_key: item.item_key,
      ...threadCreate(ctx, { ...item, agent_runtime: input.agent_runtime }),
    };
  });
  return { items, cursor: head(ctx) };
}

export function linkThread(
  ctx: Scope,
  input: {
    thread_id: string;
    related_id: string;
    kind: string;
    anchor_id?: string;
  },
) {
  visibleThread(ctx, input.thread_id);
  visibleThread(ctx, input.related_id);
  if (input.anchor_id) {
    const anchor = anchorGet(ctx, input.anchor_id);
    if (input.kind === "derived_from" && anchor.revision_id)
      requireThat(
        messageRevision(ctx, anchor.revision_id).thread_id === input.related_id,
        "quote belongs to a different origin thread",
      );
  }
  ctx.sql.exec(
    "INSERT INTO v2_thread_links VALUES (?,?,?,?,?)",
    ctx.workspace,
    input.thread_id,
    input.related_id,
    input.kind,
    asNull(input.anchor_id),
  );
  return {
    cursor: change(ctx, "thread.linked", input.related_id, input.thread_id),
  };
}

export function threadLinks(
  ctx: Scope,
  input: {
    thread_id: string;
    after_id?: string;
    limit?: number;
    incoming?: boolean;
  },
) {
  row(ctx, "threads", input.thread_id);
  const size = limit(input, 50);
  const [id = "", kind = ""] = (input.after_id ?? "").split(":");
  const [from, to] = input.incoming
    ? ["related_id", "thread_id"]
    : ["thread_id", "related_id"];
  const items = ctx.sql
    .exec<Row & { related_id: string; kind: string }>(
      `SELECT ${to} AS related_id,kind,anchor_id FROM v2_thread_links
     WHERE workspace_id=? AND ${from}=? AND (${to},kind)>(?,?) ORDER BY ${to},kind LIMIT ?`,
      ctx.workspace,
      input.thread_id,
      id,
      kind,
      size + 1,
    )
    .toArray();
  const last = items[size - 1];
  return {
    items: items.slice(0, size),
    next:
      items.length > size && last ? last.related_id + ":" + last.kind : null,
  };
}

export function resolveThread(
  ctx: Scope,
  input: { thread_id: string; resolved: boolean },
) {
  visibleThread(ctx, input.thread_id);
  ctx.sql.exec(
    "UPDATE v2_threads SET resolved=? WHERE workspace_id=? AND id=?",
    Number(input.resolved),
    ctx.workspace,
    input.thread_id,
  );
  return {
    cursor: change(
      ctx,
      input.resolved ? "thread.resolved" : "thread.reopened",
      input.thread_id,
      input.thread_id,
    ),
  };
}

const viewer = "WITH viewer(actor,now) AS (VALUES (?,?))";
const threadDelivery = `LEFT JOIN v2_requests work
  ON (work.workspace_id,work.id)=(t.workspace_id,(
    SELECT w.id FROM v2_requests w CROSS JOIN viewer AS request_viewer LEFT JOIN v2_attempts a
      ON (a.workspace_id,a.request_id)=(w.workspace_id,w.id) AND a.status='active'
    WHERE (w.workspace_id,w.thread_id)=(t.workspace_id,t.id) AND w.state='open'
    ORDER BY a.id IS NULL,w.actor_id<>request_viewer.actor,a.expires_at,w.created_seq LIMIT 1))
  LEFT JOIN v2_attempts attempt ON (attempt.workspace_id,attempt.request_id)=(work.workspace_id,work.id)
    AND attempt.status='active'`;
const messageAndAnchorChanges =
  "'thread.created','message.posted','message.revised','thread.attached'";
const contentChanges = `${messageAndAnchorChanges},'comparison.created'`;
const cardChanges = `${messageAndAnchorChanges},'thread.resolved','thread.reopened','thread.discarded','request.created'`;
const threadProjection = `t.id,t.title,t.project_id,t.worktree_id,t.actor_id,t.resolved,t.last_change,t.agent_runtime AS agent,
  coalesce((SELECT c.seq FROM v2_changes c
    WHERE (c.workspace_id,c.thread_id)=(t.workspace_id,t.id) AND c.kind IN (${contentChanges})
    ORDER BY c.seq DESC LIMIT 1),0) AS content_change,
  t.draft_state='pending' AS pending,
  (exists(SELECT 1 FROM v2_unread_overrides u
    WHERE (u.workspace_id,u.thread_id,u.actor_id)=(t.workspace_id,t.id,viewer.actor))
  OR exists(SELECT 1 FROM v2_changes c
    WHERE (c.workspace_id,c.thread_id)=(t.workspace_id,t.id) AND c.attention=1
    AND (c.actor_id<>viewer.actor OR c.kind='request.completed')
    AND c.seq>coalesce((SELECT r.seen FROM v2_read_positions r
     WHERE (r.workspace_id,r.thread_id,r.actor_id)=(t.workspace_id,t.id,viewer.actor)),0))) AS unread,
  coalesce((SELECT NOT EXISTS(SELECT 1 FROM v2_requests w
      WHERE w.workspace_id=t.workspace_id AND w.thread_id=t.id AND w.state<>'canceled'
      AND w.trigger_revision_id=(SELECT r.id FROM v2_message_revisions r
        WHERE (r.workspace_id,r.message_id)=(m.workspace_id,m.id) ORDER BY r.seq DESC LIMIT 1))
    FROM v2_messages m WHERE (m.workspace_id,m.thread_id,m.actor_id)=(t.workspace_id,t.id,viewer.actor)
      AND NOT EXISTS(SELECT 1 FROM v2_requests w WHERE w.workspace_id=m.workspace_id AND w.result_message_id=m.id)
    ORDER BY m.position DESC LIMIT 1),0) AS unsent,
  CASE WHEN work.id IS NULL THEN NULL WHEN attempt.id IS NULL THEN 'queued'
    WHEN attempt.expires_at<=viewer.now THEN 'needs_attention'
    WHEN attempt.received_at IS NULL THEN 'not_fetched' ELSE 'awaiting_answer' END AS delivery,
  attempt.id AS delivery_attempt_id,
  CASE WHEN attempt.expires_at>viewer.now THEN attempt.expires_at-viewer.now END AS delivery_expires_in_ms`;

function summary(t: ThreadSummary) {
  return {
    ...t,
    resolved: t.resolved === 1,
    pending: t.pending === 1,
    unread: t.unread === 1,
    unsent: t.unsent === 1,
  };
}

export function threadGet(ctx: Scope, thread: string) {
  const snapshot = head(ctx);
  const found = ctx.sql
    .exec<ThreadSummary>(
      `${viewer} SELECT ${threadProjection} FROM v2_threads t CROSS JOIN viewer ${threadDelivery}
       WHERE t.workspace_id=? AND t.id=? AND t.draft_state<>'discarded'`,
      ctx.actor,
      Date.now(),
      ctx.workspace,
      thread,
    )
    .toArray()[0];
  requireThat(found, "unknown threads record");
  return { thread: summary(found), snapshot };
}

export function threadList(
  ctx: Scope,
  input: {
    after_id?: string;
    limit?: number;
    project_id?: string;
    worktree_id?: string;
    collection_id?: string;
  },
) {
  if (input.project_id) row(ctx, "projects", input.project_id);
  if (input.collection_id) row(ctx, "collections", input.collection_id);
  const size = limit(input, 100);
  const snapshot = head(ctx);
  const from = input.collection_id
    ? {
        tables: `v2_collection_threads ct JOIN v2_threads t
                   ON (t.workspace_id,t.id)=(ct.workspace_id,ct.thread_id)`,
        predicate:
          "ct.workspace_id=? AND ct.thread_id>? AND ct.collection_id=?",
        sort: "ct.thread_id",
        args: [ctx.workspace, input.after_id ?? "", input.collection_id],
      }
    : {
        tables: "v2_threads t",
        predicate: "t.workspace_id=? AND t.id>?",
        sort: "t.id",
        args: [ctx.workspace, input.after_id ?? ""],
      };
  requireThat(
    !input.worktree_id || input.project_id,
    "worktree scope requires a project",
  );
  const project = input.project_id ? " AND t.project_id=?" : "";
  const worktree = input.worktree_id ? " AND t.worktree_id=?" : "";
  const items = ctx.sql
    .exec<ThreadSummary>(
      `${viewer} SELECT ${threadProjection} FROM ${from.tables} CROSS JOIN viewer ${threadDelivery}
       WHERE ${from.predicate}${project}${worktree} AND t.draft_state<>'discarded'
       ORDER BY ${from.sort} LIMIT ?`,
      ctx.actor,
      Date.now(),
      ...from.args,
      ...(input.project_id ? [input.project_id] : []),
      ...(input.worktree_id ? [input.worktree_id] : []),
      size + 1,
    )
    .toArray();
  return {
    items: items.slice(0, size).map(summary),
    next: items.length > size ? items[size - 1]!.id : null,
    snapshot,
  };
}

type InboxHistory = {
  order: string;
  known_versions?: Record<string, number>;
  known_content_versions?: Record<string, number>;
  include_members?: boolean;
  include_evidence?: boolean;
};

type InboxOpen = {
  project_id: string;
  worktree_id?: string;
  after?: number;
  paths_after?: number;
  limit?: number;
  thread_id?: string;
  fallback?: {
    order: string;
    within?: readonly string[];
    open_only?: boolean;
    preferred_id?: string;
    pinned_id?: string;
  };
  history?: InboxHistory;
};

function memberChanged(ctx: Scope, since: number) {
  return (
    ctx.sql
      .exec(
        `SELECT 1 FROM v2_changes WHERE workspace_id=? AND seq>? AND kind LIKE 'member.%' LIMIT 1`,
        ctx.workspace,
        since,
      )
      .toArray().length !== 0
  );
}

function changedPaths(
  ctx: Scope,
  project: string,
  since: number,
  worktree?: string,
) {
  return ctx.sql
    .exec<{ path: string }>(
      `WITH changed_threads AS (
      SELECT DISTINCT c.thread_id FROM v2_changes c
      JOIN v2_threads t ON (t.workspace_id,t.id)=(c.workspace_id,c.thread_id)
      WHERE c.workspace_id=? AND c.seq>? AND t.project_id=? AND c.kind IN (${cardChanges})
        AND (? IS NULL OR t.worktree_id=?)
    )
    SELECT DISTINCT v.path FROM changed_threads c
    JOIN v2_thread_anchors ta ON ta.workspace_id=? AND ta.thread_id=c.thread_id
    JOIN v2_anchors a ON (a.workspace_id,a.id)=(ta.workspace_id,ta.anchor_id)
    JOIN v2_artifact_versions v ON (v.workspace_id,v.id)=(a.workspace_id,a.version_id)
    WHERE v.path IS NOT NULL ORDER BY v.path`,
      ctx.workspace,
      since,
      project,
      asNull(worktree),
      asNull(worktree),
      ctx.workspace,
    )
    .toArray()
    .map(({ path }) => path);
}

export function inboxOpen(ctx: Scope, input: InboxOpen) {
  row(ctx, "projects", input.project_id);
  const current = head(ctx);
  if (input.after !== undefined) {
    const since = after(input);
    if (since === current) return { unchanged: true };
    if (
      since < current &&
      !memberChanged(ctx, since) &&
      !ctx.sql
        .exec(
          `SELECT 1 FROM v2_changes c JOIN v2_threads t
       ON (t.workspace_id,t.id)=(c.workspace_id,c.thread_id)
       WHERE c.workspace_id=? AND c.seq>? AND t.project_id=?
         AND (? IS NULL OR t.worktree_id=?) LIMIT 1`,
          ctx.workspace,
          since,
          input.project_id,
          asNull(input.worktree_id),
          asNull(input.worktree_id),
        )
        .toArray().length
    )
      return { unchanged: true, cursor: current };
  }

  const catalog = threadList(ctx, {
    project_id: input.project_id,
    worktree_id: input.worktree_id,
    limit: input.limit ?? 100,
  });
  const viewer = { actor_id: ctx.actor, role: ctx.role };
  const since =
    input.paths_after === undefined
      ? undefined
      : integer(input.paths_after, 0, current, "paths_after");
  const result = {
    catalog,
    viewer,
    ...(since === undefined || memberChanged(ctx, since)
      ? {}
      : {
          changed_paths: changedPaths(
            ctx,
            input.project_id,
            since,
            input.worktree_id,
          ),
        }),
  };
  if (!input.history) return result;

  let selected = catalog.items.find(({ id }) => id === input.thread_id);
  // With more pages the frontend can pick from the full catalog after paging.
  // An explicit selection on the first page, unlike a fallback, is definitive.
  if (!selected && !catalog.next && input.fallback) {
    const { order, within, open_only, preferred_id, pinned_id } =
      input.fallback;
    const eligible = within && new Set(within);
    const items = catalog.items.filter(
      ({ id, resolved }) =>
        (!eligible || eligible.has(id)) &&
        (!open_only || !resolved || id === pinned_id),
    );
    if (order === "recent")
      items.sort(
        (a, b) =>
          Number(a.resolved) - Number(b.resolved) ||
          b.last_change - a.last_change,
      );
    selected = items.find(({ id }) => id === preferred_id) ?? items[0];
  }

  if (
    !selected ||
    input.history.known_content_versions?.[selected.id] ===
      selected.content_change ||
    input.history.known_versions?.[selected.id] === selected.last_change
  )
    return result;
  return {
    ...result,
    thread: selected,
    ...inboxConversation(ctx, {
      project_id: input.project_id,
      thread_id: selected.id,
      snapshot: selected.last_change,
      history: input.history,
    }),
  };
}

export function inboxConversation(
  ctx: Scope,
  input: {
    project_id: string;
    thread_id: string;
    snapshot?: number;
    history: InboxHistory;
  },
) {
  const thread = visibleThread(ctx, input.thread_id);
  requireThat(
    thread.project_id === input.project_id,
    "thread is not in this project",
  );
  const snapshot = integer(
    input.snapshot ?? thread.last_change,
    0,
    thread.last_change,
    "snapshot",
  );
  const args = { thread_id: thread.id, snapshot, limit: 25 };
  const history =
    input.history.order === "recent"
      ? recentMessages(ctx, args)
      : messageList(ctx, args);
  const viewer = { actor_id: ctx.actor, role: ctx.role };
  return {
    history,
    viewer,
    ...(input.history.include_members
      ? { members: memberList(ctx, { limit: 100 }) }
      : {}),
    ...(input.history.include_evidence
      ? { detail: inboxEvidence(ctx, args) }
      : {}),
  };
}

export function markSeen(
  ctx: Scope,
  input: { thread_id: string; cursor: number },
) {
  visibleThread(ctx, input.thread_id);
  integer(input.cursor, 1, Number.MAX_SAFE_INTEGER, "cursor");
  requireThat(
    ctx.sql
      .exec(
        "SELECT 1 FROM v2_changes WHERE (workspace_id,thread_id,seq)=(?,?,?)",
        ctx.workspace,
        input.thread_id,
        input.cursor,
      )
      .toArray().length,
    "cursor is not a change on this thread",
  );
  const rows = ctx.sql
    .exec(
      `INSERT INTO v2_read_positions VALUES (?,?,?,?)
     ON CONFLICT(workspace_id,thread_id,actor_id) DO UPDATE SET seen=excluded.seen WHERE excluded.seen>seen RETURNING seen`,
      ctx.workspace,
      input.thread_id,
      ctx.actor,
      input.cursor,
    )
    .toArray();
  const cleared = ctx.sql
    .exec(
      "DELETE FROM v2_unread_overrides WHERE (workspace_id,thread_id,actor_id)=(?,?,?) AND seq<=? RETURNING seq",
      ctx.workspace,
      input.thread_id,
      ctx.actor,
      input.cursor,
    )
    .toArray();
  return {
    cursor:
      rows.length || cleared.length
        ? change(ctx, "thread.seen", input.thread_id, input.thread_id)
        : head(ctx),
  };
}

export function markUnread(ctx: Scope, input: { thread_id: string }) {
  visibleThread(ctx, input.thread_id);
  const cursor = change(ctx, "thread.unread", input.thread_id, input.thread_id);
  ctx.sql.exec(
    `INSERT INTO v2_unread_overrides VALUES (?,?,?,?)
     ON CONFLICT(workspace_id,thread_id,actor_id) DO UPDATE SET seq=excluded.seq`,
    ctx.workspace,
    input.thread_id,
    ctx.actor,
    cursor,
  );
  return { cursor };
}

function distinctIds(ids: readonly string[] = [], label = "anchors") {
  requireThat(
    ids.length <= 16 && new Set(ids).size === ids.length,
    `expected at most 16 distinct ${label}`,
  );
  return ids;
}

function addRevision(
  ctx: Scope,
  message: string,
  seq: number,
  body: string,
  anchors: readonly string[],
) {
  boundedText(body, 16384, "message body", anchors.length > 0);
  const revision_id = identifier();
  ctx.sql.exec(
    "INSERT INTO v2_message_revisions VALUES (?,?,?,?,?)",
    ctx.workspace,
    revision_id,
    message,
    seq,
    body,
  );
  for (const [index, id] of distinctIds(anchors).entries()) {
    row(ctx, "anchors", id);
    ctx.sql.exec(
      "INSERT INTO v2_message_anchors VALUES (?,?,?,?)",
      ctx.workspace,
      revision_id,
      id,
      index,
    );
  }
  return revision_id;
}

export function post(
  ctx: Scope,
  thread: string,
  input: MessageInput,
  runtime?: string,
) {
  const agent = agentRuntime(runtime);
  requireThat(
    visibleThread(ctx, thread).draft_state === "published",
    "send or edit the pending draft before replying",
  );
  if (input.reply_to) row(ctx, "messages", input.reply_to);
  const id = identifier();
  const cursor = change(ctx, "message.posted", id, thread, true);
  ctx.sql.exec(
    "INSERT INTO v2_messages(workspace_id,id,thread_id,actor_id,reply_to,position,agent_runtime) VALUES (?,?,?,?,?,?,?)",
    ctx.workspace,
    id,
    thread,
    ctx.actor,
    asNull(input.reply_to),
    cursor,
    agent,
  );
  const revision_id = addRevision(
    ctx,
    id,
    cursor,
    input.body,
    input.anchors ?? [],
  );
  return { id, revision_id, cursor };
}

const messageProjection = `m.id,m.thread_id,m.actor_id,m.reply_to,m.position,r.id AS revision_id,r.seq AS revision_cursor,r.body,
  (SELECT c.at FROM v2_changes c WHERE c.seq=m.position) AS at,
  coalesce(m.agent_runtime,(SELECT coalesce(s.runtime,'Agent') FROM v2_requests q
    LEFT JOIN v2_attempts a ON (a.workspace_id,a.request_id)=(q.workspace_id,q.id) AND a.status='finished'
    LEFT JOIN v2_sessions s ON (s.workspace_id,s.id)=(a.workspace_id,a.session_id)
    WHERE (q.workspace_id,q.result_message_id)=(m.workspace_id,m.id))) AS agent`;

export function messageRevision(ctx: Scope, revision: string) {
  const message = ctx.sql
    .exec<Message>(
      `SELECT ${messageProjection} FROM v2_message_revisions r
     JOIN v2_messages m ON (m.workspace_id,m.id)=(r.workspace_id,r.message_id)
     WHERE r.workspace_id=? AND r.id=?`,
      ctx.workspace,
      revision,
    )
    .toArray()[0];
  requireThat(message, "unknown message revision");
  return { ...message, anchors: revisionAnchors(ctx, revision) };
}

export function messageGet(ctx: Scope, message: string, at?: number) {
  const current = head(ctx);
  const snapshot = integer(at ?? current, 0, current, "snapshot");
  const version = ctx.sql
    .exec<{ id: string }>(
      "SELECT id FROM v2_message_revisions WHERE workspace_id=? AND message_id=? AND seq<=? ORDER BY seq DESC LIMIT 1",
      ctx.workspace,
      message,
      snapshot,
    )
    .toArray()[0];
  requireThat(version, "unknown message at this snapshot");
  return messageRevision(ctx, version.id);
}
function revisionAnchors(ctx: Scope, revision: string) {
  return ctx.sql
    .exec<{ anchor_id: string }>(
      "SELECT anchor_id FROM v2_message_anchors WHERE workspace_id=? AND revision_id=? ORDER BY position",
      ctx.workspace,
      revision,
    )
    .toArray()
    .map((r) => r.anchor_id);
}

export function edit(
  ctx: Scope,
  input: {
    message_id: string;
    expected_revision: string;
    body: string;
    anchors?: readonly string[];
  },
  draft = false,
) {
  const message = row<{ actor_id: string; thread_id: string }>(
    ctx,
    "messages",
    input.message_id,
  );
  requireThat(message.actor_id === ctx.actor, "message author required");
  requireThat(
    visibleThread(ctx, message.thread_id).draft_state ===
      (draft ? "pending" : "published"),
    "use the draft editor before sending",
  );
  const latest = ctx.sql
    .exec<{ id: string }>(
      "SELECT id FROM v2_message_revisions WHERE workspace_id=? AND message_id=? ORDER BY seq DESC LIMIT 1",
      ctx.workspace,
      input.message_id,
    )
    .one().id;
  requireThat(
    latest === input.expected_revision,
    "message revision has changed",
  );
  const cursor = change(
    ctx,
    "message.revised",
    input.message_id,
    message.thread_id,
    true,
  );
  const revision_id = addRevision(
    ctx,
    input.message_id,
    cursor,
    input.body,
    input.anchors ?? revisionAnchors(ctx, latest),
  );
  return { id: input.message_id, revision_id, cursor };
}

function historyPage(
  ctx: Scope,
  thread: string,
  page: Page,
  snapshot: number,
  through: number,
  from = 0,
  order: "ASC" | "DESC" = "ASC",
  continuation?: number,
) {
  const size = limit(page, 25),
    previous = Math.max(after(page), from);
  const rows = ctx.sql
    .exec<Message>(
      `SELECT ${messageProjection} FROM v2_messages m JOIN v2_message_revisions r
      ON r.workspace_id=m.workspace_id AND r.message_id=m.id AND r.seq=(
        SELECT max(v.seq) FROM v2_message_revisions v
        WHERE (v.workspace_id,v.message_id)=(m.workspace_id,m.id) AND v.seq<=?
      )
      WHERE m.workspace_id=? AND m.thread_id=? AND m.position>? AND m.position<=?
      ORDER BY m.position ${order} LIMIT ?`,
      snapshot,
      ctx.workspace,
      thread,
      previous,
      through,
      size + 1,
    )
    .toArray();
  const result = pageResult(
    rows,
    size,
    (m) => m.position,
    continuation ?? previous,
  );
  return {
    ...result,
    items: result.items.map((m) => ({
      ...m,
      anchors: revisionAnchors(ctx, m.revision_id),
    })),
    snapshot,
  };
}

export function messageList(
  ctx: Scope,
  input: Page & { thread_id: string; snapshot?: number },
) {
  visibleThread(ctx, input.thread_id);
  const current = head(ctx);
  const snapshot = integer(input.snapshot ?? current, 0, current, "snapshot");
  return historyPage(ctx, input.thread_id, input, snapshot, snapshot);
}

export function recentMessages(
  ctx: Scope,
  input: {
    thread_id: string;
    before?: number;
    limit?: number;
    snapshot?: number;
  },
) {
  row(ctx, "threads", input.thread_id);
  const current = head(ctx);
  const snapshot = integer(input.snapshot ?? current, 0, current, "snapshot");
  const before = integer(
    input.before ?? snapshot + 1,
    1,
    snapshot + 1,
    "before",
  );
  return historyPage(
    ctx,
    input.thread_id,
    input,
    snapshot,
    before - 1,
    0,
    "DESC",
    before,
  );
}

type ArtifactInput = {
  artifact_id?: string;
  name?: string;
  media_type: string;
  encoding: string;
  data: string;
  repository_id?: string;
  path?: string;
  revision?: string;
  base_revision?: string;
  side?: string;
  first_line?: number;
  capture?: {
    origin?: string;
    filetype?: string;
    modified?: boolean;
    git?: Record<string, string>;
  };
};
export function artifactVersion(
  ctx: Scope,
  input: ArtifactInput,
  hash: string,
) {
  boundedText(input.media_type, 128, "media type");
  boundedText(input.data, 262144, "artifact content", true);
  requireThat(
    input.encoding === "text" || input.encoding === "base64",
    "unknown artifact encoding",
  );
  if (input.encoding === "base64")
    requireThat(
      input.data.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(input.data),
      "invalid base64 content",
    );
  if (input.repository_id) {
    row(ctx, "repositories", input.repository_id);
    requireThat(input.path, "repository provenance requires a relative path");
  }
  if (input.path !== undefined) {
    boundedText(input.path, 2048, "source path");
    requireThat(
      !/^[\\/]|[\\:\x00-\x1f]/.test(input.path) &&
        !input.path.split("/").includes(".."),
      "invalid relative source path",
    );
  }
  if (input.revision !== undefined)
    boundedText(input.revision, 512, "source revision");
  if (input.base_revision !== undefined)
    boundedText(input.base_revision, 512, "base revision");
  if (input.first_line !== undefined)
    integer(input.first_line, 1, Number.MAX_SAFE_INTEGER, "first_line");
  const artifact_id = input.artifact_id ?? identifier();
  if (input.artifact_id) {
    row(ctx, "artifacts", artifact_id);
    requireThat(input.name === undefined, "name belongs to a new artifact");
  } else {
    requireThat(input.name !== undefined, "name required for a new artifact");
    boundedText(input.name, 512, "artifact name");
    ctx.sql.exec(
      "INSERT INTO v2_artifacts VALUES (?,?,?)",
      ctx.workspace,
      artifact_id,
      input.name,
    );
  }
  ctx.sql.exec(
    "INSERT INTO v2_content VALUES (?,?,?,?) ON CONFLICT(workspace_id,digest) DO NOTHING",
    ctx.workspace,
    hash,
    input.encoding,
    input.data,
  );
  const capture = input.capture && JSON.stringify(input.capture);
  if (capture) boundedText(capture, 4096, "capture metadata");
  const id = identifier();
  const cursor = change(ctx, "artifact.version", id);
  ctx.sql.exec(
    "INSERT INTO v2_artifact_versions VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
    ctx.workspace,
    id,
    artifact_id,
    cursor,
    hash,
    input.media_type,
    asNull(input.repository_id),
    asNull(input.path),
    asNull(input.revision),
    asNull(input.base_revision),
    asNull(input.side),
    asNull(input.first_line),
    asNull(capture),
  );
  return { id, artifact_id, cursor };
}

export function artifactGet(ctx: Scope, version: string) {
  const result = ctx.sql
    .exec<Row>(
      `SELECT v.id,v.artifact_id,v.seq AS cursor,a.name,v.media_type,v.repository_id,v.path,v.revision,v.base_revision,v.side,v.first_line,v.capture,b.encoding,b.data
     FROM v2_artifact_versions v
     JOIN v2_artifacts a ON (a.workspace_id,a.id)=(v.workspace_id,v.artifact_id)
     JOIN v2_content b ON (b.workspace_id,b.digest)=(v.workspace_id,v.digest)
     WHERE v.workspace_id=? AND v.id=?`,
      ctx.workspace,
      version,
    )
    .toArray()[0];
  requireThat(result, "unknown artifact version");
  const { capture, data, encoding, ...versionRecord } = result;
  return {
    ...versionRecord,
    data,
    encoding,
    ...(typeof capture === "string" ? { capture: JSON.parse(capture) } : {}),
  };
}

export function artifactVersions(
  ctx: Scope,
  input: Page & { artifact_id: string },
) {
  row(ctx, "artifacts", input.artifact_id);
  const size = limit(input, 50),
    previous = after(input);
  const rows = ctx.sql
    .exec<Row & { cursor: number }>(
      `SELECT id,seq AS cursor,media_type,repository_id,path,revision,base_revision,side,first_line
     FROM v2_artifact_versions WHERE workspace_id=? AND artifact_id=? AND seq>? ORDER BY seq LIMIT ?`,
      ctx.workspace,
      input.artifact_id,
      previous,
      size + 1,
    )
    .toArray();
  return pageResult(rows, size, (version) => version.cursor, previous);
}

export function anchorCreate(ctx: Scope, input: AnchorInput) {
  requireThat(
    Boolean(input.revision_id) !== Boolean(input.version_id),
    "anchor requires exactly one immutable target",
  );
  requireThat(
    (input.start === undefined) === (input.end === undefined),
    "anchor range requires both offsets",
  );
  if (input.start === undefined) {
    if (input.version_id) row(ctx, "artifact_versions", input.version_id);
    if (input.revision_id) row(ctx, "message_revisions", input.revision_id);
  } else {
    const version = input.version_id
      ? artifactGet(ctx, input.version_id)
      : undefined;
    const message = input.revision_id
      ? row<{ body: string }>(ctx, "message_revisions", input.revision_id)
      : undefined;
    const body = message?.body ?? version?.data;
    requireThat(
      typeof body === "string" && (!version || version.encoding === "text"),
      "only text supports an anchor range",
    );
    const length = Array.from(body).length;
    integer(input.start, 0, length - 1, "start");
    integer(input.end!, input.start + 1, length, "end");
  }
  const id = identifier();
  ctx.sql.exec(
    "INSERT INTO v2_anchors VALUES (?,?,?,?,?,?)",
    ctx.workspace,
    id,
    asNull(input.revision_id),
    asNull(input.version_id),
    asNull(input.start),
    asNull(input.end),
  );
  return { id, cursor: change(ctx, "anchor.created", id) };
}

export function anchorGet(ctx: Scope, id: string) {
  const { revision_id, version_id, start, end } = row<Anchor>(
    ctx,
    "anchors",
    id,
  );
  return { id, revision_id, version_id, start, end };
}

export function evidence(ctx: Scope, ids: readonly string[]) {
  return distinctIds(ids).map((id) => {
    const anchor = anchorGet(ctx, id);
    return {
      anchor,
      ...(anchor.version_id
        ? { version: artifactGet(ctx, anchor.version_id) }
        : {}),
      ...(anchor.revision_id
        ? { message: messageRevision(ctx, anchor.revision_id) }
        : {}),
    };
  });
}

export function threadLocations(
  ctx: Scope,
  input: Page & { project_id: string; worktree_id?: string; path?: string },
) {
  row(ctx, "projects", input.project_id);
  const size = limit(input, 8),
    previous = after(input);
  const rows = ctx.sql
    .exec<{
      id: string;
      title: string;
      resolved: number;
      pending: number;
      anchor_id: string;
      seq: number;
      created_at: number;
    }>(
      `SELECT t.id,t.title,t.resolved,t.draft_state='pending' AS pending,ta.anchor_id,ta.seq,
       (SELECT c.at FROM v2_changes c WHERE (c.workspace_id,c.thread_id)=(t.workspace_id,t.id)
        AND c.kind='thread.created' ORDER BY c.seq LIMIT 1) AS created_at
       FROM v2_thread_anchors ta
       JOIN v2_threads t ON (t.workspace_id,t.id)=(ta.workspace_id,ta.thread_id)
       JOIN v2_anchors a ON (a.workspace_id,a.id)=(ta.workspace_id,ta.anchor_id)
       JOIN v2_artifact_versions v ON (v.workspace_id,v.id)=(a.workspace_id,a.version_id)
       WHERE (t.workspace_id,t.project_id)=(?,?) AND ta.seq>? AND t.draft_state<>'discarded'
       AND (? IS NULL OR t.worktree_id=?)
       AND v.path IS NOT NULL AND (? IS NULL OR v.path=?) ORDER BY ta.seq LIMIT ?`,
      ctx.workspace,
      input.project_id,
      previous,
      asNull(input.worktree_id),
      asNull(input.worktree_id),
      asNull(input.path),
      asNull(input.path),
      size + 1,
    )
    .toArray();
  const page = pageResult(rows, size, (r) => r.seq, previous);
  const snapshot = head(ctx);
  return {
    ...page,
    items: page.items.map(({ anchor_id, resolved, pending, ...r }) => {
      const latest = historyPage(
        ctx,
        r.id,
        { limit: 1 },
        snapshot,
        snapshot,
        0,
        "DESC",
      ).items[0];
      const display = latest && {
        author:
          latest.agent ??
          (latest.actor_id === ctx.actor
            ? "You"
            : row<{ name: string }>(ctx, "members", latest.actor_id).name),
        body: latest.body,
      };
      return {
        ...r,
        resolved: resolved === 1,
        pending: pending === 1,
        ...(display ? { latest: display } : {}),
        ...evidence(ctx, [anchor_id])[0]!,
      };
    }),
  };
}

export function attachThread(
  ctx: Scope,
  input: { thread_id: string; anchor_id: string },
) {
  row(ctx, "threads", input.thread_id);
  row(ctx, "anchors", input.anchor_id);
  const found = ctx.sql
    .exec(
      "SELECT 1 FROM v2_thread_anchors WHERE (workspace_id,thread_id,anchor_id)=(?,?,?)",
      ctx.workspace,
      input.thread_id,
      input.anchor_id,
    )
    .toArray().length;
  if (found) return { cursor: head(ctx) };
  const seq = change(
    ctx,
    "thread.attached",
    input.anchor_id,
    input.thread_id,
    true,
  );
  ctx.sql.exec(
    "INSERT INTO v2_thread_anchors VALUES (?,?,?,?)",
    ctx.workspace,
    input.thread_id,
    input.anchor_id,
    seq,
  );
  return { cursor: seq };
}

export function threadAnchors(ctx: Scope, input: Page & { thread_id: string }) {
  row(ctx, "threads", input.thread_id);
  const size = limit(input, 100),
    previous = after(input);
  return pageResult(
    ctx.sql
      .exec<{ anchor_id: string; seq: number }>(
        `SELECT anchor_id,seq FROM v2_thread_anchors WHERE workspace_id=? AND thread_id=? AND seq>? ORDER BY seq LIMIT ?`,
        ctx.workspace,
        input.thread_id,
        previous,
        size + 1,
      )
      .toArray(),
    size,
    (x) => x.seq,
    previous,
  );
}

export function comparisonCreate(
  ctx: Scope,
  input: {
    thread_id: string;
    label: string;
    before_id: string;
    after_id: string;
  },
) {
  row(ctx, "threads", input.thread_id);
  boundedText(input.label, 256, "comparison label");
  row(ctx, "anchors", input.before_id);
  row(ctx, "anchors", input.after_id);
  const id = identifier(),
    cursor = change(ctx, "comparison.created", id, input.thread_id, true);
  ctx.sql.exec(
    "INSERT INTO v2_comparisons VALUES (?,?,?,?,?,?,?)",
    ctx.workspace,
    id,
    input.thread_id,
    input.label,
    input.before_id,
    input.after_id,
    cursor,
  );
  return { id, cursor };
}

export function comparisonList(
  ctx: Scope,
  input: Page & { thread_id: string },
) {
  row(ctx, "threads", input.thread_id);
  const size = limit(input, 50),
    previous = after(input);
  const rows = ctx.sql
    .exec<{
      id: string;
      label: string;
      before_id: string;
      after_id: string;
      seq: number;
    }>(
      "SELECT id,label,before_id,after_id,seq FROM v2_comparisons WHERE workspace_id=? AND thread_id=? AND seq>? ORDER BY seq LIMIT ?",
      ctx.workspace,
      input.thread_id,
      previous,
      size + 1,
    )
    .toArray();
  return pageResult(rows, size, (comparison) => comparison.seq, previous);
}

// Page attached anchors and comparisons together in change order. Each page
// hydrates at most eight anchors, even if all entries are comparisons.
export function inboxEvidence(
  ctx: Scope,
  input: { thread_id: string; snapshot?: number; after?: number },
) {
  const thread = visibleThread(ctx, input.thread_id);
  const snapshot = integer(
    input.snapshot ?? thread.last_change,
    0,
    thread.last_change,
    "snapshot",
  );
  const previous = after(input);
  const size = 4;
  const page = { thread_id: thread.id, after: previous, limit: size + 1 };
  const links = [
    ...threadAnchors(ctx, page).items,
    ...comparisonList(ctx, page).items,
  ]
    .filter(({ seq }) => seq <= snapshot)
    .sort((a, b) => a.seq - b.seq);
  const { items, cursor, has_more } = pageResult(
    links,
    size,
    ({ seq }) => seq,
    previous,
  );
  const anchors = items.filter((item) => "anchor_id" in item);
  const comparisons = items.filter((item) => "before_id" in item);
  const ids = new Set([
    ...anchors.map(({ anchor_id }) => anchor_id),
    ...comparisons.flatMap(({ before_id, after_id }) => [before_id, after_id]),
  ]);
  return {
    anchors,
    comparisons,
    evidence: evidence(ctx, [...ids]),
    cursor,
    has_more,
    snapshot,
  };
}

type RequestInput = {
  thread_id: string;
  instructions: string;
  trigger_revision_id?: string;
  recipient_actor_id?: string;
  recipient_session_id?: string;
  mode?: string;
  history?: readonly { thread_id: string; after?: number; through?: number }[];
  anchors?: readonly string[];
};

function recipient(
  ctx: Scope,
  input: Pick<
    RequestInput,
    "recipient_actor_id" | "recipient_session_id" | "mode"
  >,
) {
  requireThat(
    !(input.recipient_actor_id && input.recipient_session_id),
    "select one recipient",
  );
  const session = input.recipient_session_id
    ? row<{ actor_id: string }>(ctx, "sessions", input.recipient_session_id)
    : undefined;
  const id = input.recipient_actor_id ?? session?.actor_id;
  if (id) {
    const actor = row<{ active: number; role: string }>(ctx, "members", id);
    requireThat(
      actor.active === 1 && actor.role !== "reader",
      "recipient cannot claim work",
    );
  }
  const mode = input.mode ?? "queue";
  requireThat(
    mode !== "steer" || session,
    "steering requires a session recipient",
  );
  return mode;
}

export function requestCreate(ctx: Scope, input: RequestInput) {
  const thread = visibleThread(ctx, input.thread_id);
  if (thread.draft_state === "pending") {
    draftMessage(ctx, input.thread_id, input.trigger_revision_id);
    ctx.sql.exec(
      "UPDATE v2_threads SET draft_state='published' WHERE workspace_id=? AND id=?",
      ctx.workspace,
      input.thread_id,
    );
  }
  boundedText(input.instructions, 16384, "instructions");
  if (input.trigger_revision_id) {
    requireThat(
      messageRevision(ctx, input.trigger_revision_id).thread_id ===
        input.thread_id,
      "request trigger must belong to the request thread",
    );
  }
  const mode = recipient(ctx, input);
  const windows = input.history ?? [{ thread_id: input.thread_id }];
  requireThat(
    windows.length <= 16 &&
      new Set(windows.map((x) => x.thread_id)).size === windows.length,
    "expected at most 16 distinct history threads",
  );
  const id = identifier(),
    context = head(ctx);
  const cursor = change(ctx, "request.created", id, input.thread_id);
  ctx.sql.exec(
    `INSERT INTO v2_requests(workspace_id,id,thread_id,actor_id,instructions,trigger_revision_id,recipient_actor_id,recipient_session_id,mode,state,context_cursor,created_seq,route_seq)
     VALUES (?,?,?,?,?,?,?,?,?,'open',?,?,?)`,
    ctx.workspace,
    id,
    input.thread_id,
    ctx.actor,
    input.instructions,
    asNull(input.trigger_revision_id),
    asNull(input.recipient_actor_id),
    asNull(input.recipient_session_id),
    mode,
    context,
    cursor,
    cursor,
  );
  for (const [position, window] of windows.entries()) {
    row(ctx, "threads", window.thread_id);
    const through = integer(window.through ?? context, 0, context, "through");
    const from = integer(window.after ?? 0, 0, through, "history after");
    ctx.sql.exec(
      "INSERT INTO v2_request_history VALUES (?,?,?,?,?,?)",
      ctx.workspace,
      id,
      window.thread_id,
      from,
      through,
      position,
    );
  }
  for (const [index, anchor] of distinctIds(input.anchors).entries()) {
    row(ctx, "anchors", anchor);
    ctx.sql.exec(
      "INSERT INTO v2_request_anchors VALUES (?,?,?,?)",
      ctx.workspace,
      id,
      anchor,
      index,
    );
  }
  return { id, cursor };
}

// The inbox sends one immutable assignment per human revision. This is a
// convenience over requests.create; other clients can choose their own context.
type SendInput = Pick<
  RequestInput,
  "thread_id" | "recipient_session_id" | "recipient_actor_id" | "mode"
>;

export function sendThread(ctx: Scope, input: SendInput) {
  const outcome = saveLatest(ctx, input);
  requireThat(!outcome.error, outcome.error ?? "unable to save request");
  const { id, skipped } = outcome;
  return { id, skipped, cursor: head(ctx) };
}

function saveLatest(
  ctx: Scope,
  input: SendInput,
  thread = visibleThread(ctx, input.thread_id),
): { id: string | null; skipped: boolean; error?: string } {
  const message = ctx.sql
    .exec<{ id: string }>(
      `SELECT m.id FROM v2_messages m WHERE (m.workspace_id,m.thread_id,m.actor_id)=(?,?,?)
     AND NOT EXISTS(SELECT 1 FROM v2_requests w WHERE w.workspace_id=m.workspace_id AND w.result_message_id=m.id)
     ORDER BY m.position DESC LIMIT 1`,
      ctx.workspace,
      input.thread_id,
      ctx.actor,
    )
    .toArray()[0];
  if (!message) return { id: null, skipped: true };
  const latest = messageGet(ctx, message.id);
  const existing = ctx.sql
    .exec<{ id: string }>(
      `SELECT id FROM v2_requests WHERE (workspace_id,thread_id,trigger_revision_id)=(?,?,?)
     AND state<>'canceled' ORDER BY created_seq DESC LIMIT 1`,
      ctx.workspace,
      input.thread_id,
      latest.revision_id,
    )
    .toArray()[0];
  if (existing) return { id: existing.id, skipped: true };
  if (thread.draft_state === "pending" && thread.actor_id !== ctx.actor)
    return {
      id: null,
      skipped: true,
      error: "only the author can send an unsent draft",
    };
  if (!latest.body.trim())
    return {
      id: null,
      skipped: true,
      error: "request instructions cannot be blank",
    };
  const evidence = ctx.sql
    .exec<{ anchor_id: string }>(
      `SELECT anchor_id FROM (
       SELECT anchor_id,seq FROM v2_thread_anchors WHERE (workspace_id,thread_id)=(?,?)
       UNION ALL SELECT before_id,seq FROM v2_comparisons WHERE (workspace_id,thread_id)=(?,?)
       UNION ALL SELECT after_id,seq FROM v2_comparisons WHERE (workspace_id,thread_id)=(?,?)
     ) GROUP BY anchor_id ORDER BY MAX(seq) DESC, anchor_id LIMIT 16`,
      ctx.workspace,
      input.thread_id,
      ctx.workspace,
      input.thread_id,
      ctx.workspace,
      input.thread_id,
    )
    .toArray();
  const { id } = requestCreate(ctx, {
    ...input,
    instructions: latest.body,
    trigger_revision_id: latest.revision_id,
    anchors: evidence.map((item) => item.anchor_id),
  });
  return { id, skipped: false };
}

function batchIDs(ids: readonly string[]) {
  requireThat(
    ids.length > 0 && ids.length <= 25 && new Set(ids).size === ids.length,
    "expected 1 to 25 distinct batch IDs",
  );
  return ids;
}

export function sendBatch(
  ctx: Scope,
  input: Omit<SendInput, "thread_id"> & {
    project_id: string;
    worktree_id?: string;
    thread_ids?: readonly string[];
    after_id?: string;
    published_only?: boolean;
  },
) {
  row(ctx, "projects", input.project_id);
  const mode = recipient(ctx, input);
  requireThat(
    !input.thread_ids || !input.after_id,
    "use thread_ids or after_id, not both",
  );
  const candidates = input.thread_ids
    ? undefined
    : ctx.sql
        .exec<Thread>(
          `SELECT t.* FROM v2_threads t WHERE (t.workspace_id,t.project_id)=(?,?) AND t.id>?
     AND t.resolved=0 AND t.draft_state<>'discarded'
     AND (? IS NULL OR t.worktree_id=?)
     AND (t.draft_state<>'pending' OR (t.actor_id=? AND NOT ?))
     AND EXISTS(SELECT 1 FROM v2_messages m WHERE (m.workspace_id,m.thread_id,m.actor_id)=(t.workspace_id,t.id,?)
       AND NOT EXISTS(SELECT 1 FROM v2_requests w WHERE (w.workspace_id,w.result_message_id)=(m.workspace_id,m.id)))
     ORDER BY t.id LIMIT 26`,
          ctx.workspace,
          input.project_id,
          input.after_id ?? "",
          asNull(input.worktree_id),
          asNull(input.worktree_id),
          ctx.actor,
          input.published_only ? 1 : 0,
          ctx.actor,
        )
        .toArray();
  const rows = candidates?.slice(0, 25);
  const ids = rows ? rows.map(({ id }) => id) : batchIDs(input.thread_ids!);
  const items = ids.map((thread_id, index) => {
    const thread =
      rows?.[index] ??
      ctx.sql
        .exec<Thread>(
          "SELECT * FROM v2_threads WHERE (workspace_id,id,project_id)=(?,?,?)",
          ctx.workspace,
          thread_id,
          input.project_id,
        )
        .toArray()[0];
    const skipped = { thread_id, request_id: null, status: "skipped" };
    if (
      !thread ||
      (input.worktree_id !== undefined &&
        thread.worktree_id !== input.worktree_id) ||
      thread.resolved ||
      thread.draft_state === "discarded" ||
      (input.published_only && thread.draft_state === "pending")
    )
      return skipped;
    const saved = saveLatest(ctx, { ...input, thread_id }, thread);
    if (saved.error)
      return { ...skipped, status: "failed", error: saved.error };
    if (!saved.id) return skipped;
    const request = row<RequestRow>(ctx, "requests", saved.id);
    if (
      request.state !== "open" ||
      request.mode !== mode ||
      request.actor_id !== ctx.actor ||
      request.recipient_session_id !== asNull(input.recipient_session_id) ||
      request.recipient_actor_id !== asNull(input.recipient_actor_id)
    )
      return skipped;
    const active =
      ctx.sql
        .exec(
          `SELECT 1 FROM v2_attempts WHERE (workspace_id,request_id)=(?,?) AND status='active'`,
          ctx.workspace,
          request.id,
        )
        .toArray().length !== 0;
    return {
      thread_id,
      request_id: saved.id,
      status: saved.skipped ? "existing" : "saved",
      dispatchable: !active,
    };
  });
  return {
    items,
    next: candidates?.length === 26 ? candidates[24]!.id : null,
    cursor: head(ctx),
  };
}

export function claimBatch(
  ctx: Scope,
  input: {
    project_id: string;
    worktree_id?: string;
    request_ids: readonly string[];
    session_id: string;
    lease_ms?: number;
    mode: string;
    exact_session?: boolean;
    expected_route?: number;
  },
) {
  row(ctx, "projects", input.project_id);
  requireThat(
    input.expected_route === undefined ||
      (input.request_ids.length === 1 && input.exact_session),
    "an expected route requires one request and an exact session",
  );
  requireThat(
    row<{ actor_id: string }>(ctx, "sessions", input.session_id).actor_id ===
      ctx.actor,
    "session belongs to another actor",
  );
  const items = batchIDs(input.request_ids).map((request_id) => {
    // Unlike an explicit recovery, an ordinary delivery batch must not take
    // over an active attempt, even after its deadline.
    const request = ctx.sql
      .exec<RequestRow>(
        `SELECT r.* FROM v2_requests r JOIN v2_threads t
      ON (t.workspace_id,t.id)=(r.workspace_id,r.thread_id)
      WHERE (r.workspace_id,r.id,t.project_id,r.actor_id,r.state,r.mode)=(?,?,?,?,'open',?)
      AND (? IS NULL OR t.worktree_id=?)
      AND (r.recipient_session_id=? OR (r.recipient_session_id IS NULL AND NOT ?))
      AND (? IS NULL OR r.route_seq=?)
      AND NOT EXISTS(SELECT 1 FROM v2_attempts a WHERE (a.workspace_id,a.request_id)=(r.workspace_id,r.id) AND a.status='active')`,
        ctx.workspace,
        request_id,
        input.project_id,
        ctx.actor,
        input.mode,
        asNull(input.worktree_id),
        asNull(input.worktree_id),
        input.session_id,
        input.exact_session ? 1 : 0,
        asNull(input.expected_route),
        asNull(input.expected_route),
      )
      .toArray()[0];
    const attempt = request
      ? claim(ctx, { ...input, request_id }).attempt
      : null;
    return {
      request_id,
      thread_id: request?.thread_id ?? null,
      attempt_id: attempt?.id ?? null,
    };
  });
  return { items, cursor: head(ctx) };
}

function publicRequest({
  id,
  thread_id,
  actor_id,
  instructions,
  trigger_revision_id,
  recipient_actor_id,
  recipient_session_id,
  mode,
  state,
  context_cursor,
  created_seq,
  route_seq,
  result_message_id,
}: RequestRow) {
  return {
    id,
    thread_id,
    actor_id,
    instructions,
    trigger_revision_id,
    recipient_actor_id,
    recipient_session_id,
    mode,
    state,
    context_cursor,
    created_seq,
    route_seq,
    result_message_id,
  };
}

export function requestGet(ctx: Scope, id: string) {
  const request = row<RequestRow>(ctx, "requests", id);
  const history = ctx.sql
    .exec<Row>(
      "SELECT thread_id,after_position,through_position FROM v2_request_history WHERE workspace_id=? AND request_id=? ORDER BY position",
      ctx.workspace,
      id,
    )
    .toArray();
  const anchors = ctx.sql
    .exec<{ anchor_id: string }>(
      "SELECT anchor_id FROM v2_request_anchors WHERE workspace_id=? AND request_id=? ORDER BY position",
      ctx.workspace,
      id,
    )
    .toArray()
    .map((r) => r.anchor_id);
  const attempt = ctx.sql
    .exec<Attempt>(
      `SELECT id,request_id,actor_id,session_id,generation,expires_at,received_at,status FROM v2_attempts
     WHERE (workspace_id,request_id,generation)=(?,?,?)`,
      ctx.workspace,
      id,
      request.generation,
    )
    .toArray()[0];
  return {
    ...publicRequest(request),
    history,
    anchors,
    attempt: attempt ?? null,
  };
}

export function requestList(ctx: Scope, input: Page & { thread_id: string }) {
  row(ctx, "threads", input.thread_id);
  const size = limit(input, 25),
    previous = after(input);
  const rows = ctx.sql
    .exec<RequestRow>(
      "SELECT * FROM v2_requests WHERE workspace_id=? AND thread_id=? AND created_seq>? ORDER BY created_seq LIMIT ?",
      ctx.workspace,
      input.thread_id,
      previous,
      size + 1,
    )
    .toArray();
  return pageResult(
    rows.map(publicRequest),
    size,
    (r) => r.created_seq,
    previous,
  );
}

export function pendingRequests(
  ctx: Scope,
  input: Page & {
    project_id: string;
    worktree_id?: string;
    thread_id?: string;
  },
) {
  row(ctx, "projects", input.project_id);
  const size = limit(input, 25),
    previous = after(input);
  const rows = ctx.sql
    .exec<RequestRow>(
      `SELECT r.* FROM v2_requests r
     JOIN v2_threads t ON (t.workspace_id,t.id)=(r.workspace_id,r.thread_id)
     WHERE (r.workspace_id,t.project_id,r.actor_id)=(?,?,?) AND r.state='open' AND r.created_seq>?
     AND (? IS NULL OR r.thread_id=?) AND (? IS NULL OR t.worktree_id=?)
     AND NOT EXISTS(SELECT 1 FROM v2_attempts a WHERE (a.workspace_id,a.request_id)=(r.workspace_id,r.id) AND a.status='active')
     ORDER BY r.created_seq LIMIT ?`,
      ctx.workspace,
      input.project_id,
      ctx.actor,
      previous,
      asNull(input.thread_id),
      asNull(input.thread_id),
      asNull(input.worktree_id),
      asNull(input.worktree_id),
      size + 1,
    )
    .toArray();
  return pageResult(
    rows.map(publicRequest),
    size,
    (r) => r.created_seq,
    previous,
  );
}

export function requestHistory(
  ctx: Scope,
  input: Page & { request_id: string; thread_id: string },
) {
  const request = row<RequestRow>(ctx, "requests", input.request_id);
  const range = ctx.sql
    .exec<{ after_position: number; through_position: number }>(
      "SELECT after_position,through_position FROM v2_request_history WHERE (workspace_id,request_id,thread_id)=(?,?,?)",
      ctx.workspace,
      input.request_id,
      input.thread_id,
    )
    .toArray()[0];
  requireThat(range, "thread is not part of the submitted request");
  return historyPage(
    ctx,
    input.thread_id,
    input,
    request.context_cursor,
    range.through_position,
    range.after_position,
  );
}

function endActiveAttempt(
  ctx: Scope,
  request: RequestRow,
  status: "expired" | "finished" | "canceled",
) {
  const ended = ctx.sql
    .exec<{ id: string }>(
      `UPDATE v2_attempts SET status=? WHERE workspace_id=? AND request_id=?
       AND status='active' RETURNING id`,
      status,
      ctx.workspace,
      request.id,
    )
    .toArray()[0];
  if (ended) change(ctx, `attempt.${status}`, ended.id, request.thread_id);
}

export function claim(
  ctx: Scope,
  input: { request_id?: string; session_id?: string; lease_ms?: number },
) {
  if (input.session_id) {
    requireThat(
      row<{ actor_id: string }>(ctx, "sessions", input.session_id).actor_id ===
        ctx.actor,
      "session belongs to another actor",
    );
  }
  const lease = integer(input.lease_ms ?? 60000, 1000, 3600000, "lease_ms");
  const now = Date.now();
  const request = ctx.sql
    .exec<RequestRow>(
      `SELECT r.* FROM v2_requests r WHERE r.workspace_id=? AND r.state='open'
     AND (? IS NULL OR r.id=?)
     AND (r.recipient_actor_id IS NULL OR r.recipient_actor_id=?)
     AND (r.recipient_session_id IS NULL OR r.recipient_session_id=?)
     AND NOT EXISTS(SELECT 1 FROM v2_attempts a WHERE (a.workspace_id,a.request_id)=(r.workspace_id,r.id)
       AND a.status='active' AND a.expires_at>?) ORDER BY r.created_seq LIMIT 1`,
      ctx.workspace,
      asNull(input.request_id),
      asNull(input.request_id),
      ctx.actor,
      asNull(input.session_id),
      now,
    )
    .toArray()[0];
  if (!request) return { attempt: null, cursor: head(ctx) };
  // The claim query excludes unexpired leases and runs in this same transaction.
  endActiveAttempt(ctx, request, "expired");
  const attempt: Attempt = {
    id: identifier(),
    request_id: request.id,
    generation: request.generation + 1,
    actor_id: ctx.actor,
    session_id: asNull(input.session_id),
    expires_at: now + lease,
    received_at: null,
    status: "active",
  };
  ctx.sql.exec(
    "UPDATE v2_requests SET generation=? WHERE workspace_id=? AND id=?",
    attempt.generation,
    ctx.workspace,
    request.id,
  );
  ctx.sql.exec(
    "INSERT INTO v2_attempts VALUES (?,?,?,?,?,?,?,?,?)",
    ctx.workspace,
    attempt.id,
    request.id,
    attempt.generation,
    ctx.actor,
    attempt.session_id,
    attempt.expires_at,
    null,
    attempt.status,
  );
  return {
    attempt,
    cursor: change(ctx, "attempt.claimed", attempt.id, request.thread_id),
  };
}

function activeAttempt(ctx: Scope, id: string, now: number) {
  const attempt = row<Attempt>(ctx, "attempts", id);
  const request = row<RequestRow>(ctx, "requests", attempt.request_id);
  requireThat(
    attempt.actor_id === ctx.actor &&
      attempt.status === "active" &&
      attempt.expires_at > now &&
      attempt.generation === request.generation &&
      request.state === "open",
    "claim lost or not owned by caller",
  );
  return { attempt, request };
}

export function recordAttempt(
  ctx: Scope,
  input: { attempt_id: string; lease_ms?: number },
  action: "acknowledged" | "renewed" | "released",
) {
  const now = Date.now(),
    { attempt, request } = activeAttempt(ctx, input.attempt_id, now);
  if (action === "acknowledged") {
    if (attempt.received_at !== null) return { cursor: head(ctx) };
    ctx.sql.exec(
      "UPDATE v2_attempts SET received_at=? WHERE workspace_id=? AND id=?",
      now,
      ctx.workspace,
      attempt.id,
    );
  } else if (action === "renewed") {
    const lease = integer(input.lease_ms ?? 60000, 1000, 3600000, "lease_ms");
    ctx.sql.exec(
      "UPDATE v2_attempts SET expires_at=max(expires_at,?) WHERE workspace_id=? AND id=?",
      now + lease,
      ctx.workspace,
      attempt.id,
    );
  } else {
    ctx.sql.exec(
      "UPDATE v2_attempts SET status='released' WHERE workspace_id=? AND id=?",
      ctx.workspace,
      attempt.id,
    );
  }
  return {
    cursor: change(ctx, `attempt.${action}`, attempt.id, request.thread_id),
  };
}

export function finish(
  ctx: Scope,
  input: MessageInput & { attempt_id: string },
) {
  const { request } = activeAttempt(ctx, input.attempt_id, Date.now());
  const result = post(ctx, request.thread_id, input);
  endActiveAttempt(ctx, request, "finished");
  ctx.sql.exec(
    "UPDATE v2_requests SET state='completed',result_message_id=? WHERE workspace_id=? AND id=?",
    result.id,
    ctx.workspace,
    request.id,
  );
  return {
    id: result.id,
    revision_id: result.revision_id,
    cursor: change(
      ctx,
      "request.completed",
      request.id,
      request.thread_id,
      true,
    ),
  };
}

export function cancel(
  ctx: Scope,
  input: { request_id: string; pending_only?: boolean },
) {
  const request = row<RequestRow>(ctx, "requests", input.request_id);
  requireThat(
    request.actor_id === ctx.actor || ctx.role === "owner",
    "request owner required",
  );
  requireThat(request.state === "open", "request is no longer open");
  if (input.pending_only)
    requireThat(
      !ctx.sql
        .exec(
          "SELECT 1 FROM v2_attempts WHERE (workspace_id,request_id)=(?,?) AND status='active'",
          ctx.workspace,
          request.id,
        )
        .toArray().length,
      "request has already been claimed",
    );
  endActiveAttempt(ctx, request, "canceled");
  ctx.sql.exec(
    "UPDATE v2_requests SET state='canceled' WHERE workspace_id=? AND id=?",
    ctx.workspace,
    request.id,
  );
  return {
    cursor: change(ctx, "request.canceled", request.id, request.thread_id),
  };
}

export function assign(
  ctx: Scope,
  input: Pick<
    RequestInput,
    "recipient_actor_id" | "recipient_session_id" | "mode"
  > & {
    request_id: string;
    expected_route: number;
    expected_attempt?: string;
    expired_only?: boolean;
  },
) {
  const request = row<RequestRow>(ctx, "requests", input.request_id);
  requireThat(
    request.actor_id === ctx.actor || ctx.role === "owner",
    "request owner required",
  );
  requireThat(
    request.state === "open" && request.route_seq === input.expected_route,
    "request assignment has changed",
  );
  const active = ctx.sql
    .exec<{ id: string; expires_at: number }>(
      "SELECT id,expires_at FROM v2_attempts WHERE workspace_id=? AND request_id=? AND status='active'",
      ctx.workspace,
      request.id,
    )
    .toArray()[0];
  requireThat(
    active?.id === input.expected_attempt,
    "request attempt has changed",
  );
  if (input.expired_only)
    requireThat(
      active && active.expires_at <= Date.now(),
      "delivery has not expired",
    );
  const mode = recipient(ctx, { ...input, mode: input.mode ?? request.mode });
  if (active)
    endActiveAttempt(ctx, request, input.expired_only ? "expired" : "canceled");
  const cursor = change(ctx, "request.assigned", request.id, request.thread_id);
  ctx.sql.exec(
    "UPDATE v2_requests SET recipient_actor_id=?,recipient_session_id=?,mode=?,route_seq=? WHERE workspace_id=? AND id=?",
    asNull(input.recipient_actor_id),
    asNull(input.recipient_session_id),
    mode,
    cursor,
    ctx.workspace,
    request.id,
  );
  return { cursor };
}

export function attemptList(ctx: Scope, input: Page & { request_id: string }) {
  row(ctx, "requests", input.request_id);
  const size = limit(input, 50),
    previous = after(input);
  const rows = ctx.sql
    .exec<Attempt>(
      `SELECT id,request_id,actor_id,session_id,generation,expires_at,received_at,status FROM v2_attempts
     WHERE workspace_id=? AND request_id=? AND generation>? ORDER BY generation LIMIT ?`,
      ctx.workspace,
      input.request_id,
      previous,
      size + 1,
    )
    .toArray();
  return pageResult(rows, size, (attempt) => attempt.generation, previous);
}
