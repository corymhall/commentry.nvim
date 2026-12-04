import type { Sql, SqlReader, SqlRow } from "apps";
import type { CheckoutInput, ToolInput } from "./api.js";

export const receiptRetentionMs = 30 * 24 * 60 * 60 * 1000;

export type SqlParam = string | number | null;

export type ScopeInput = Pick<
  ToolInput<"sync">,
  | "scope"
  | "unassigned_only"
  | "repo_key"
  | "worktree_key"
  | "project_id"
  | "worktree_id"
>;

export type ThreadRef = {
  id: string;
  project_id: string | null;
  worktree_id: string | null;
};

export type ChangeScope = {
  project_id?: string | null;
  worktree_id?: string | null;
  id?: string | null;
};

export type ThreadSummary = Record<string, unknown> & {
  id: string;
  project_id: string | null;
  worktree_id: string | null;
  tags: string[];
  status: string;
  seen_seq: number;
  last_seq: number;
  content_seq: number;
  unread: boolean;
  unsent: boolean;
};

export type ResolvedScope = {
  kind: "worktree" | "project" | "global" | "all";
  unassignedOnly: boolean;
  project: SqlRow | null;
  worktree: SqlRow | null;
  empty: boolean;
  args: string[];
  where: (tableAlias: string) => string;
};

function utf8Bytes(value: string) {
  return new TextEncoder().encode(value);
}

export function utf8ByteLength(value: string): number {
  return utf8Bytes(value).length;
}

export function generateId(): string {
  return crypto.randomUUID();
}

export function assertCondition(
  condition: unknown,
  message: string,
): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

export function requireText(
  value: string,
  maxBytes: number,
  label: string,
  allowEmpty = false,
): string {
  const hasContent = allowEmpty || value.trim().length > 0;
  assertCondition(
    hasContent && utf8Bytes(value).length <= maxBytes,
    `invalid ${label}`,
  );
  return value;
}

export function requireInteger(
  value: number,
  min: number,
  max: number,
  field: string,
): number {
  assertCondition(
    Number.isSafeInteger(value) && value >= min && value <= max,
    `invalid ${field}`,
  );
  return value;
}

export function parseAgentRuntime(value?: string): string | null {
  assertCondition(
    value === undefined || /^[a-z][a-z0-9_-]{0,31}$/.test(value),
    "invalid agent_runtime",
  );
  return value ?? null;
}

export const MAX_THREAD_TAGS = 16;

export function parseTags(tags?: readonly string[]): string[] {
  if (!tags || tags.length === 0) {
    return [];
  }
  assertCondition(tags.length <= 32, "too many tags");
  const unique = new Set<string>();
  for (const tag of tags) {
    assertCondition(/^[a-z0-9][a-z0-9_-]{0,31}$/.test(tag), "invalid tag");
    unique.add(tag);
  }
  assertCondition(
    unique.size <= MAX_THREAD_TAGS,
    `expected at most ${MAX_THREAD_TAGS} tags`,
  );
  return Array.from(unique).sort();
}

export function setThreadTags(
  tx: SqlReader,
  threadId: string,
  nextTags: readonly string[],
): boolean {
  const currentTags = queryAll<{ tag: string }>(
    tx,
    "SELECT tag FROM thread_tags WHERE thread_id=? ORDER BY tag ASC",
    threadId,
  ).map((row) => row.tag);

  if (
    currentTags.length === nextTags.length &&
    currentTags.every((tag, index) => tag === nextTags[index])
  ) {
    return false;
  }

  const nextSet = new Set(nextTags);
  const currentSet = new Set(currentTags);

  for (const tag of currentTags) {
    if (!nextSet.has(tag)) {
      tx.exec(
        "DELETE FROM thread_tags WHERE thread_id=? AND tag=?",
        threadId,
        tag,
      );
    }
  }
  for (const tag of nextTags) {
    if (!currentSet.has(tag)) {
      tx.exec(
        "INSERT INTO thread_tags(thread_id,tag) VALUES (?,?)",
        threadId,
        tag,
      );
    }
  }
  return true;
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", utf8Bytes(value));
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

function sortObjectKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortObjectKeys);
  }
  if (value && typeof value === "object") {
    const sortedEntries = Object.entries(value)
      .filter(([, entryValue]) => entryValue !== undefined)
      .sort(([leftKey], [rightKey]) => (leftKey < rightKey ? -1 : 1))
      .map(([entryKey, entryValue]) => [entryKey, sortObjectKeys(entryValue)]);
    return Object.fromEntries(sortedEntries);
  }
  return value;
}

export function queryAll<Row extends SqlRow = SqlRow>(
  sql: SqlReader,
  statement: string,
  ...params: SqlParam[]
): Row[] {
  return sql.exec<Row>(statement, ...params).toArray();
}

export function queryFirst<Row extends SqlRow = SqlRow>(
  sql: SqlReader,
  statement: string,
  ...params: SqlParam[]
): Row | undefined {
  return queryAll<Row>(sql, statement, ...params)[0];
}

export function currentChangeSeq(sql: SqlReader): number {
  const row = sql
    .exec<{ seq: number | null }>("SELECT MAX(seq) AS seq FROM changes")
    .one();
  return row.seq ?? 0;
}

export function appendChange(
  sql: SqlReader,
  kind: string,
  recordId: string,
  target: ChangeScope,
  updatesContent = false,
  timestamp = Date.now(),
): number {
  const params: SqlParam[] = [
    target.project_id ?? null,
    target.worktree_id ?? null,
    target.id ?? null,
    kind,
    recordId,
    timestamp,
  ];
  const { seq } = sql
    .exec<{ seq: number }>(
      "INSERT INTO changes(project_id,worktree_id,thread_id,kind,record_id,at) VALUES (?,?,?,?,?,?) RETURNING seq",
      ...params,
    )
    .one();

  if (target.id) {
    sql.exec(
      "UPDATE threads SET last_seq=?,content_seq=CASE WHEN ?=1 THEN ? ELSE content_seq END WHERE id=?",
      seq,
      updatesContent ? 1 : 0,
      seq,
      target.id,
    );
  }
  return seq;
}

function normalizeReceiptThread(thread: unknown) {
  if (
    thread &&
    typeof thread === "object" &&
    !Array.isArray(thread) &&
    !("tags" in thread)
  ) {
    return { ...(thread as Record<string, unknown>), tags: [] };
  }
  return thread;
}

function normalizeReceiptResult<Result>(value: Result): Result {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return value;
  }
  const record = value as Record<string, unknown>;
  let next: Record<string, unknown> | null = null;

  if (record.thread !== undefined) {
    const normalized = normalizeReceiptThread(record.thread);
    if (normalized !== record.thread) {
      next = { ...record, thread: normalized };
    }
  }
  if (Array.isArray(record.items)) {
    let changed = false;
    const items = record.items.map((item) => {
      if (item && typeof item === "object" && "thread" in item) {
        const entry = item as Record<string, unknown>;
        const normalized = normalizeReceiptThread(entry.thread);
        if (normalized !== entry.thread) {
          changed = true;
          return { ...entry, thread: normalized };
        }
      }
      return item;
    });
    if (changed) {
      next = { ...(next ?? record), items };
    }
  }
  return (next ?? value) as Result;
}

export async function runIdempotentWrite<
  Input extends { readonly key: string },
  Result,
>(
  sql: Sql,
  operation: string,
  input: Input,
  apply: (tx: SqlReader, input: Input) => Result,
): Promise<Result> {
  requireText(input.key, 160, "write key");
  const { key, ...payload } = input;
  const inputHash = await sha256Hex(
    JSON.stringify([operation, sortObjectKeys(payload)]),
  );

  return sql.transaction((tx) => {
    const now = Date.now();
    tx.exec("DELETE FROM receipts WHERE expires_at<=?", now);

    const priorReceipt = queryFirst<{
      op: string;
      input_hash: string;
      result_json: string;
    }>(tx, "SELECT op,input_hash,result_json FROM receipts WHERE key=?", key);

    if (priorReceipt) {
      assertCondition(
        priorReceipt.op === operation && priorReceipt.input_hash === inputHash,
        "write key already used with different input",
      );
      return {
        result: normalizeReceiptResult(
          JSON.parse(priorReceipt.result_json) as Result,
        ),
      };
    }

    const result = apply(tx, input);
    tx.exec(
      "INSERT INTO receipts VALUES (?,?,?,?,?)",
      key,
      operation,
      inputHash,
      JSON.stringify(result),
      now + receiptRetentionMs,
    );
    return { result };
  }).result;
}

export function ensureProject(
  sql: SqlReader,
  checkout: Pick<CheckoutInput, "repo_key" | "name">,
): string {
  const repoKey = requireText(checkout.repo_key, 256, "repo_key");
  const projectName = requireText(checkout.name, 256, "checkout name");
  const now = Date.now();

  let projectId = queryFirst<{ id: string }>(
    sql,
    "SELECT id FROM projects WHERE repo_key=?",
    repoKey,
  )?.id;

  if (!projectId) {
    projectId = generateId();
    sql.exec(
      "INSERT INTO projects VALUES (?,?,?,?)",
      projectId,
      repoKey,
      projectName,
      now,
    );
    appendChange(
      sql,
      "project.created",
      projectId,
      { project_id: projectId },
      false,
      now,
    );
  }

  return projectId;
}

export function ensureCheckout(
  sql: SqlReader,
  checkout: CheckoutInput,
): { project_id: string; worktree_id: string } {
  const projectId = ensureProject(sql, checkout);
  const worktreeKey = requireText(checkout.worktree_key, 256, "worktree_key");
  const projectName = requireText(checkout.name, 256, "checkout name");
  const worktreeName = requireText(
    checkout.worktree_name ?? projectName,
    256,
    "worktree name",
  );
  const now = Date.now();

  let worktreeId = queryFirst<{ id: string }>(
    sql,
    "SELECT id FROM worktrees WHERE project_id=? AND worktree_key=?",
    projectId,
    worktreeKey,
  )?.id;

  if (!worktreeId) {
    worktreeId = generateId();
    sql.exec(
      "INSERT INTO worktrees VALUES (?,?,?,?,?)",
      worktreeId,
      projectId,
      worktreeKey,
      worktreeName,
      now,
    );
    appendChange(
      sql,
      "worktree.created",
      worktreeId,
      { project_id: projectId, worktree_id: worktreeId },
      false,
      now,
    );
  }

  return { project_id: projectId, worktree_id: worktreeId };
}

export function resolveScope(sql: SqlReader, input: ScopeInput): ResolvedScope {
  const hasWorktreeFilter = Boolean(input.worktree_id || input.worktree_key);
  const hasProjectFilter = Boolean(input.project_id || input.repo_key);
  const unassignedOnly = input.unassigned_only === true;
  const kind =
    input.scope ??
    (hasWorktreeFilter ? "worktree" : hasProjectFilter ? "project" : "all");

  assertCondition(
    !(input.project_id && input.repo_key) &&
      !(input.worktree_id && input.worktree_key),
    "conflicting scope identifiers",
  );
  assertCondition(
    !unassignedOnly || (kind !== "worktree" && kind !== "global"),
    "unassigned_only cannot be used with worktree or global scope",
  );

  if (kind === "global") {
    assertCondition(
      !hasProjectFilter && !hasWorktreeFilter,
      "scope 'global' cannot include filters",
    );
    return {
      kind,
      unassignedOnly: false,
      project: null,
      worktree: null,
      empty: false,
      args: [],
      where: (tableAlias: string) => ` AND ${tableAlias}.project_id IS NULL`,
    };
  }

  if (kind === "all") {
    assertCondition(
      !hasProjectFilter && !hasWorktreeFilter,
      "scope 'all' cannot include filters",
    );
    return {
      kind,
      unassignedOnly,
      project: null,
      worktree: null,
      empty: false,
      args: [],
      where: (tableAlias: string) =>
        unassignedOnly ? ` AND ${tableAlias}.worktree_id IS NULL` : "",
    };
  }

  let project: SqlRow | null = null;
  let worktree: SqlRow | null = null;

  if (input.worktree_id) {
    assertCondition(kind === "worktree", "invalid scope");
    worktree =
      queryFirst(
        sql,
        "SELECT * FROM worktrees WHERE id=?",
        input.worktree_id,
      ) ?? null;
    assertCondition(worktree, "unknown worktree");
    project = queryFirst(
      sql,
      "SELECT * FROM projects WHERE id=?",
      worktree.project_id as string,
    )!;
    if (input.project_id) {
      assertCondition(
        project.id === input.project_id,
        "worktree does not belong to project",
      );
    }
    if (input.repo_key) {
      assertCondition(
        project.repo_key === input.repo_key,
        "worktree does not belong to project",
      );
    }
  } else {
    assertCondition(
      hasProjectFilter &&
        (kind === "project" ? !input.worktree_id : Boolean(input.worktree_key)),
      "invalid scope filters",
    );
    project =
      queryFirst(
        sql,
        input.project_id
          ? "SELECT * FROM projects WHERE id=?"
          : "SELECT * FROM projects WHERE repo_key=?",
        (input.project_id ?? input.repo_key)!,
      ) ?? null;

    if (input.project_id) {
      assertCondition(project, "unknown project");
    }

    if (project && input.worktree_key) {
      worktree =
        queryFirst(
          sql,
          "SELECT * FROM worktrees WHERE project_id=? AND worktree_key=?",
          project.id as string,
          input.worktree_key,
        ) ?? null;
    }
  }

  const empty = !project || (kind === "worktree" && !worktree);
  let args: string[] = [];
  if (!empty) {
    args =
      kind === "project"
        ? [project!.id as string]
        : [project!.id as string, worktree!.id as string];
  }

  return {
    kind,
    unassignedOnly,
    project,
    worktree,
    empty,
    args,
    where: (tableAlias: string) =>
      kind === "project"
        ? unassignedOnly
          ? ` AND ${tableAlias}.project_id=? AND ${tableAlias}.worktree_id IS NULL`
          : ` AND ${tableAlias}.project_id=?`
        : ` AND ${tableAlias}.project_id=? AND ${tableAlias}.worktree_id=?`,
  };
}

export function matchesScope(scope: ResolvedScope, thread: ThreadRef): boolean {
  if (scope.kind === "global") {
    return thread.project_id === null;
  }
  if (scope.kind === "all") {
    return !scope.unassignedOnly || thread.worktree_id === null;
  }
  if (scope.empty || !scope.project) {
    return false;
  }
  if (thread.project_id !== scope.project.id) {
    return false;
  }
  if (scope.kind === "worktree") {
    return Boolean(scope.worktree && thread.worktree_id === scope.worktree.id);
  }
  return !scope.unassignedOnly || thread.worktree_id === null;
}

export function insertMessage(
  tx: SqlReader,
  thread: ThreadRef,
  authorKind: "human" | "agent",
  authorLabel: string | null,
  body: string,
  replyToId: string | null = null,
  deliveryId: string | null = null,
  timestamp = Date.now(),
): SqlRow {
  const messageId = generateId();
  const seq = appendChange(
    tx,
    "message.created",
    messageId,
    thread,
    true,
    timestamp,
  );
  return tx
    .exec(
      "INSERT INTO messages(id,thread_id,seq,author_kind,author_label,body,reply_to_id,delivery_id,created_at) VALUES (?,?,?,?,?,?,?,?,?) RETURNING *",
      messageId,
      thread.id,
      seq,
      authorKind,
      authorLabel,
      body,
      replyToId,
      deliveryId,
      timestamp,
    )
    .one();
}

export const THREAD_SELECT_SQL = `SELECT t.id,t.project_id,t.worktree_id,t.title,t.status,t.author_kind,t.author_label,
  t.seen_seq,t.last_seq,t.content_seq,t.origin_thread_id,t.created_at,
  COALESCE((SELECT json_group_array(tag) FROM (SELECT tt.tag FROM thread_tags tt WHERE tt.thread_id=t.id ORDER BY tt.tag ASC)), '[]') AS tags_json,
  (t.unread_override=1 OR EXISTS(SELECT 1 FROM changes c WHERE c.thread_id=t.id AND c.seq>t.seen_seq AND (
    c.kind='delivery.completed' OR (c.kind='thread.created' AND t.author_kind='agent')
    OR (c.kind='message.created' AND EXISTS(SELECT 1 FROM messages m WHERE m.id=c.record_id AND m.author_kind='agent'))))) AS unread,
  COALESCE((SELECT NOT EXISTS(SELECT 1 FROM deliveries d WHERE d.thread_id=t.id AND d.state<>'canceled' AND d.trigger_message_id=m.id)
    FROM messages m WHERE m.thread_id=t.id AND m.author_kind='human' ORDER BY m.seq DESC LIMIT 1),0) AS unsent,
  d.id AS delivery_id,d.state AS delivery_state,d.generation AS delivery_generation,d.mode AS delivery_mode,d.target_session AS delivery_target_session
  FROM threads t LEFT JOIN deliveries d ON d.thread_id=t.id AND d.state IN ('queued','sent','working')`;

export function mapThreadRow(row: SqlRow): ThreadSummary {
  const {
    tags_json: tagsJson,
    unread,
    unsent,
    delivery_id: deliveryId,
    delivery_state: deliveryState,
    delivery_generation: deliveryGeneration,
    delivery_mode: deliveryMode,
    delivery_target_session: deliveryTargetSession,
    ...baseFields
  } = row;

  const delivery = deliveryId
    ? {
        id: deliveryId,
        state: deliveryState,
        generation: deliveryGeneration,
        mode: deliveryMode,
        target_session: deliveryTargetSession,
      }
    : null;

  return {
    ...baseFields,
    tags:
      typeof tagsJson === "string" ? (JSON.parse(tagsJson) as string[]) : [],
    unread: unread === 1,
    unsent: unsent === 1,
    delivery,
  } as unknown as ThreadSummary;
}

export function queryThreads(
  sql: SqlReader,
  whereClause: string,
  ...params: SqlParam[]
): ThreadSummary[] {
  return queryAll(
    sql,
    `${THREAD_SELECT_SQL} WHERE t.status<>'discarded'${whereClause}`,
    ...params,
  ).map(mapThreadRow);
}

export function requireThread(sql: SqlReader, threadId: string): ThreadSummary {
  const thread = queryThreads(sql, " AND t.id=?", threadId)[0];
  assertCondition(thread, "unknown thread");
  return thread;
}

export function readThreadMessages(
  sql: SqlReader,
  threadId: string,
  snapshotSeq?: number,
): SqlRow[] {
  const cutoffSeq = snapshotSeq ?? null;
  return queryAll(
    sql,
    "SELECT * FROM messages WHERE thread_id=? AND (? IS NULL OR seq<=?) ORDER BY seq ASC",
    threadId,
    cutoffSeq,
    cutoffSeq,
  );
}
