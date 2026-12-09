import { Clock, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { CheckoutInput, ScopeInput } from "./api.ts";

export const receiptRetentionMs = 30 * 24 * 60 * 60 * 1000;

export type SqlParam = string | number | null;
export type SqlValue = string | number | null | Uint8Array;
export type SqlRow = Record<string, SqlValue>;

export class CommentryError extends Schema.TaggedError<CommentryError>()(
  "CommentryError",
  { message: Schema.String },
) {}

export type ProjectRecord = {
  readonly id: string;
  readonly repo_key: string;
  readonly name: string;
  readonly created_at: number;
};

export type WorktreeRecord = {
  readonly id: string;
  readonly project_id: string;
  readonly worktree_key: string;
  readonly name: string;
  readonly created_at: number;
};

export type ActiveDeliveryRecord = {
  readonly id: string;
  readonly state: "queued" | "sent" | "working";
  readonly generation: number;
  readonly mode: "queue" | "steer";
  readonly target_session: string | null;
};

export type ThreadSummary = {
  readonly id: string;
  readonly project_id: string | null;
  readonly worktree_id: string | null;
  readonly title: string;
  readonly status: "draft" | "open" | "resolved";
  readonly author_kind: "human" | "agent";
  readonly author_label: string | null;
  readonly seen_seq: number;
  readonly last_seq: number;
  readonly content_seq: number;
  readonly origin_thread_id: string | null;
  readonly created_at: number;
  readonly tags: string[];
  readonly unread: boolean;
  readonly unsent: boolean;
  readonly delivery: ActiveDeliveryRecord | null;
};

export type MessageRecord = {
  readonly id: string;
  readonly thread_id: string;
  readonly seq: number;
  readonly author_kind: "human" | "agent";
  readonly author_label: string | null;
  readonly body: string;
  readonly reply_to_id: string | null;
  readonly delivery_id: string | null;
  readonly created_at: number;
  readonly edited_at: number | null;
};

export type DeliveryRecord = {
  readonly id: string;
  readonly thread_id: string;
  readonly trigger_message_id: string | null;
  readonly instructions: string;
  readonly mode: "queue" | "steer";
  readonly state: "queued" | "sent" | "working" | "completed" | "canceled";
  readonly generation: number;
  readonly target_session: string | null;
  readonly result_message_id: string | null;
  readonly created_seq: number;
  readonly updated_seq: number;
  readonly snapshot_seq: number;
};

export type ChangeRecord = {
  readonly seq: number;
  readonly project_id: string | null;
  readonly worktree_id: string | null;
  readonly thread_id: string | null;
  readonly kind: string;
  readonly record_id: string;
  readonly at: number;
};

export type ThreadRef = {
  readonly id: string;
  readonly project_id: string | null;
  readonly worktree_id: string | null;
};

export type ChangeScope = {
  readonly project_id?: string | null;
  readonly worktree_id?: string | null;
  readonly id?: string | null;
};

export type ResolvedScope = {
  readonly kind: "worktree" | "project" | "global" | "all";
  readonly unassignedOnly: boolean;
  readonly project: ProjectRecord | null;
  readonly worktree: WorktreeRecord | null;
  readonly empty: boolean;
  readonly args: string[];
  readonly where: (tableAlias: string) => string;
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

export function fail(message: string): Effect.Effect<never, CommentryError> {
  return Effect.fail(new CommentryError({ message }));
}

export function ensure(
  condition: unknown,
  message: string,
): Effect.Effect<void, CommentryError> {
  return condition ? Effect.void : fail(message);
}

export function ensureDefined<T>(
  value: T | null | undefined,
  message: string,
): Effect.Effect<T, CommentryError> {
  return value !== null && value !== undefined
    ? Effect.succeed(value)
    : fail(message);
}

export function requireText(
  value: string,
  maxBytes: number,
  label: string,
  allowEmpty = false,
): Effect.Effect<string, CommentryError> {
  const hasContent = allowEmpty || value.trim().length > 0;
  if (!hasContent || utf8Bytes(value).length > maxBytes) {
    return fail(`invalid ${label}`);
  }
  return Effect.succeed(value);
}

export function requireInteger(
  value: number,
  min: number,
  max: number,
  field: string,
): Effect.Effect<number, CommentryError> {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    return fail(`invalid ${field}`);
  }
  return Effect.succeed(value);
}

export function parseAgentRuntime(
  value?: string,
): Effect.Effect<string | null, CommentryError> {
  if (value !== undefined && !/^[a-z][a-z0-9_-]{0,31}$/.test(value)) {
    return fail("invalid agent_runtime");
  }
  return Effect.succeed(value ?? null);
}

export const MAX_THREAD_TAGS = 16;

export function parseTags(
  tags?: readonly string[],
): Effect.Effect<string[], CommentryError> {
  if (!tags || tags.length === 0) {
    return Effect.succeed([]);
  }
  if (tags.length > 32) {
    return fail("too many tags");
  }
  const unique = new Set<string>();
  for (const tag of tags) {
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(tag)) {
      return fail("invalid tag");
    }
    unique.add(tag);
  }
  if (unique.size > MAX_THREAD_TAGS) {
    return fail(`expected at most ${MAX_THREAD_TAGS} tags`);
  }
  return Effect.succeed(Array.from(unique).sort());
}

export function sha256Hex(value: string): Effect.Effect<string> {
  return Effect.promise(async () => {
    const digest = await crypto.subtle.digest("SHA-256", utf8Bytes(value));
    return Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
  });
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

export function queryAll<Row extends object = SqlRow>(
  sql: SqlClient.SqlClient,
  statement: string,
  ...params: readonly SqlParam[]
): Effect.Effect<Row[]> {
  return sql.unsafe<Row>(statement, params).pipe(
    Effect.map((rows) => [...rows]),
    Effect.orDie,
  );
}

export function queryFirst<Row extends object = SqlRow>(
  sql: SqlClient.SqlClient,
  statement: string,
  ...params: readonly SqlParam[]
): Effect.Effect<Row | undefined> {
  return Effect.map(
    queryAll<Row>(sql, statement, ...params),
    (rows) => rows[0],
  );
}

export function queryOne<Row extends object = SqlRow>(
  sql: SqlClient.SqlClient,
  statement: string,
  ...params: readonly SqlParam[]
): Effect.Effect<Row> {
  return Effect.flatMap(queryAll<Row>(sql, statement, ...params), (rows) =>
    rows.length === 1
      ? Effect.succeed(rows[0]!)
      : Effect.die(new Error(`Expected one row, got ${rows.length}`)),
  );
}

export function execSql(
  sql: SqlClient.SqlClient,
  statement: string,
  ...params: readonly SqlParam[]
): Effect.Effect<void> {
  return sql.unsafe(statement, params).raw.pipe(Effect.asVoid, Effect.orDie);
}

export function setThreadTags(
  sql: SqlClient.SqlClient,
  threadId: string,
  nextTags: readonly string[],
): Effect.Effect<boolean> {
  return Effect.gen(function* () {
    const currentTags = (yield* queryAll<{ tag: string }>(
      sql,
      "SELECT tag FROM thread_tags WHERE thread_id=? ORDER BY tag ASC",
      threadId,
    )).map((row) => row.tag);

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
        yield* execSql(
          sql,
          "DELETE FROM thread_tags WHERE thread_id=? AND tag=?",
          threadId,
          tag,
        );
      }
    }
    for (const tag of nextTags) {
      if (!currentSet.has(tag)) {
        yield* execSql(
          sql,
          "INSERT INTO thread_tags(thread_id,tag) VALUES (?,?)",
          threadId,
          tag,
        );
      }
    }
    return true;
  });
}

export function currentChangeSeq(
  sql: SqlClient.SqlClient,
): Effect.Effect<number> {
  return Effect.map(
    queryOne<{ seq: number | null }>(
      sql,
      "SELECT MAX(seq) AS seq FROM changes",
    ),
    (row) => row.seq ?? 0,
  );
}

export function appendChange(
  sql: SqlClient.SqlClient,
  kind: string,
  recordId: string,
  target: ChangeScope,
  updatesContent = false,
  timestamp?: number,
): Effect.Effect<number> {
  return Effect.gen(function* () {
    const at = timestamp ?? (yield* Clock.currentTimeMillis);
    const params: SqlParam[] = [
      target.project_id ?? null,
      target.worktree_id ?? null,
      target.id ?? null,
      kind,
      recordId,
      at,
    ];
    const { seq } = yield* queryOne<{ seq: number }>(
      sql,
      "INSERT INTO changes(project_id,worktree_id,thread_id,kind,record_id,at) VALUES (?,?,?,?,?,?) RETURNING seq",
      ...params,
    );

    if (target.id) {
      yield* execSql(
        sql,
        "UPDATE threads SET last_seq=?,content_seq=CASE WHEN ?=1 THEN ? ELSE content_seq END WHERE id=?",
        seq,
        updatesContent ? 1 : 0,
        seq,
        target.id,
      );
    }
    return seq;
  });
}

export function runReadTransaction<Result>(
  sql: SqlClient.SqlClient,
  body: Effect.Effect<Result, CommentryError>,
): Effect.Effect<Result, CommentryError> {
  return sql.withTransaction(body).pipe(
    Effect.provideService(SqlClient.BeginTransaction, "BEGIN"),
    Effect.catchTag("SqlError", (error) => Effect.die(error)),
  );
}

export function runIdempotentWrite<
  Input extends { readonly key: string },
  Result,
>(
  sql: SqlClient.SqlClient,
  operation: string,
  input: Input,
  apply: (
    tx: SqlClient.SqlClient,
    input: Input,
  ) => Effect.Effect<Result, CommentryError>,
): Effect.Effect<Result, CommentryError> {
  return Effect.gen(function* () {
    yield* requireText(input.key, 160, "write key");
    const { key, ...payload } = input;
    const inputHash = yield* sha256Hex(
      JSON.stringify([operation, sortObjectKeys(payload)]),
    );

    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          yield* execSql(sql, "DELETE FROM receipts WHERE expires_at<=?", now);

          const priorReceipt = yield* queryFirst<{
            op: string;
            input_hash: string;
            result_json: string;
          }>(
            sql,
            "SELECT op,input_hash,result_json FROM receipts WHERE key=?",
            key,
          );

          if (priorReceipt) {
            yield* ensure(
              priorReceipt.op === operation &&
                priorReceipt.input_hash === inputHash,
              "write key already used with different input",
            );
            return JSON.parse(priorReceipt.result_json) as Result;
          }

          const result = yield* apply(sql, input);
          yield* execSql(
            sql,
            "INSERT INTO receipts VALUES (?,?,?,?,?)",
            key,
            operation,
            inputHash,
            JSON.stringify(result),
            now + receiptRetentionMs,
          );
          return result;
        }),
      )
      .pipe(Effect.catchTag("SqlError", (error) => Effect.die(error)));
  });
}

export function ensureProject(
  sql: SqlClient.SqlClient,
  checkout: Pick<CheckoutInput, "repo_key" | "name">,
): Effect.Effect<string, CommentryError> {
  return Effect.gen(function* () {
    const repoKey = yield* requireText(checkout.repo_key, 256, "repo_key");
    const projectName = yield* requireText(checkout.name, 256, "checkout name");
    const now = yield* Clock.currentTimeMillis;

    let projectId = (yield* queryFirst<{ id: string }>(
      sql,
      "SELECT id FROM projects WHERE repo_key=?",
      repoKey,
    ))?.id;

    if (!projectId) {
      projectId = generateId();
      yield* execSql(
        sql,
        "INSERT INTO projects VALUES (?,?,?,?)",
        projectId,
        repoKey,
        projectName,
        now,
      );
      yield* appendChange(
        sql,
        "project.created",
        projectId,
        { project_id: projectId },
        false,
        now,
      );
    }

    return projectId;
  });
}

export function ensureCheckout(
  sql: SqlClient.SqlClient,
  checkout: CheckoutInput,
): Effect.Effect<{ project_id: string; worktree_id: string }, CommentryError> {
  return Effect.gen(function* () {
    const projectId = yield* ensureProject(sql, checkout);
    const worktreeKey = yield* requireText(
      checkout.worktree_key,
      256,
      "worktree_key",
    );
    const projectName = yield* requireText(checkout.name, 256, "checkout name");
    const worktreeName = yield* requireText(
      checkout.worktree_name ?? projectName,
      256,
      "worktree name",
    );
    const now = yield* Clock.currentTimeMillis;

    let worktreeId = (yield* queryFirst<{ id: string }>(
      sql,
      "SELECT id FROM worktrees WHERE project_id=? AND worktree_key=?",
      projectId,
      worktreeKey,
    ))?.id;

    if (!worktreeId) {
      worktreeId = generateId();
      yield* execSql(
        sql,
        "INSERT INTO worktrees VALUES (?,?,?,?,?)",
        worktreeId,
        projectId,
        worktreeKey,
        worktreeName,
        now,
      );
      yield* appendChange(
        sql,
        "worktree.created",
        worktreeId,
        { project_id: projectId, worktree_id: worktreeId },
        false,
        now,
      );
    }

    return { project_id: projectId, worktree_id: worktreeId };
  });
}

export function resolveScope(
  sql: SqlClient.SqlClient,
  input: ScopeInput,
): Effect.Effect<ResolvedScope, CommentryError> {
  return Effect.gen(function* () {
    const hasWorktreeFilter = Boolean(input.worktree_id || input.worktree_key);
    const hasProjectFilter = Boolean(input.project_id || input.repo_key);
    const unassignedOnly = input.unassigned_only === true;
    const kind =
      input.scope ??
      (hasWorktreeFilter ? "worktree" : hasProjectFilter ? "project" : "all");

    yield* ensure(
      !(input.project_id && input.repo_key) &&
        !(input.worktree_id && input.worktree_key),
      "conflicting scope identifiers",
    );
    yield* ensure(
      !unassignedOnly || (kind !== "worktree" && kind !== "global"),
      "unassigned_only cannot be used with worktree or global scope",
    );

    if (kind === "global") {
      yield* ensure(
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
      yield* ensure(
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

    let project: ProjectRecord | null = null;
    let worktree: WorktreeRecord | null = null;

    if (input.worktree_id) {
      yield* ensure(kind === "worktree", "invalid scope");
      worktree = yield* ensureDefined(
        yield* queryFirst<WorktreeRecord>(
          sql,
          "SELECT * FROM worktrees WHERE id=?",
          input.worktree_id,
        ),
        "unknown worktree",
      );
      project = yield* queryOne<ProjectRecord>(
        sql,
        "SELECT * FROM projects WHERE id=?",
        worktree.project_id,
      );
      if (input.project_id) {
        yield* ensure(
          project.id === input.project_id,
          "worktree does not belong to project",
        );
      }
      if (input.repo_key) {
        yield* ensure(
          project.repo_key === input.repo_key,
          "worktree does not belong to project",
        );
      }
    } else {
      yield* ensure(
        hasProjectFilter &&
          (kind === "project"
            ? !input.worktree_id
            : Boolean(input.worktree_key)),
        "invalid scope filters",
      );
      const foundProject = yield* queryFirst<ProjectRecord>(
        sql,
        input.project_id
          ? "SELECT * FROM projects WHERE id=?"
          : "SELECT * FROM projects WHERE repo_key=?",
        yield* ensureDefined(
          input.project_id ?? input.repo_key,
          "invalid scope filters",
        ),
      );

      if (input.project_id) {
        project = yield* ensureDefined(foundProject, "unknown project");
      } else {
        project = foundProject ?? null;
      }

      if (project && input.worktree_key) {
        worktree =
          (yield* queryFirst<WorktreeRecord>(
            sql,
            "SELECT * FROM worktrees WHERE project_id=? AND worktree_key=?",
            project.id,
            input.worktree_key,
          )) ?? null;
      }
    }

    const empty = !project || (kind === "worktree" && !worktree);
    let args: string[] = [];
    if (project && kind === "project") {
      args = [project.id];
    } else if (project && worktree && kind === "worktree") {
      args = [project.id, worktree.id];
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
  });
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
  sql: SqlClient.SqlClient,
  thread: ThreadRef,
  authorKind: "human" | "agent",
  authorLabel: string | null,
  body: string,
  replyToId: string | null = null,
  deliveryId: string | null = null,
  timestamp?: number,
): Effect.Effect<MessageRecord> {
  return Effect.gen(function* () {
    const at = timestamp ?? (yield* Clock.currentTimeMillis);
    const messageId = generateId();
    const seq = yield* appendChange(
      sql,
      "message.created",
      messageId,
      thread,
      true,
      at,
    );
    return yield* queryOne<MessageRecord>(
      sql,
      "INSERT INTO messages(id,thread_id,seq,author_kind,author_label,body,reply_to_id,delivery_id,created_at) VALUES (?,?,?,?,?,?,?,?,?) RETURNING *",
      messageId,
      thread.id,
      seq,
      authorKind,
      authorLabel,
      body,
      replyToId,
      deliveryId,
      at,
    );
  });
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

type RawThreadRow = {
  readonly id: string;
  readonly project_id: string | null;
  readonly worktree_id: string | null;
  readonly title: string;
  readonly status: "draft" | "open" | "resolved";
  readonly author_kind: "human" | "agent";
  readonly author_label: string | null;
  readonly seen_seq: number;
  readonly last_seq: number;
  readonly content_seq: number;
  readonly origin_thread_id: string | null;
  readonly created_at: number;
  readonly tags_json: string | null;
  readonly unread: number;
  readonly unsent: number;
  readonly delivery_id: string | null;
  readonly delivery_state: "queued" | "sent" | "working" | null;
  readonly delivery_generation: number | null;
  readonly delivery_mode: "queue" | "steer" | null;
  readonly delivery_target_session: string | null;
};

export function mapThreadRow(row: RawThreadRow): ThreadSummary {
  const delivery: ActiveDeliveryRecord | null = row.delivery_id
    ? {
        id: row.delivery_id,
        state: row.delivery_state!,
        generation: row.delivery_generation!,
        mode: row.delivery_mode!,
        target_session: row.delivery_target_session,
      }
    : null;

  return {
    id: row.id,
    project_id: row.project_id,
    worktree_id: row.worktree_id,
    title: row.title,
    status: row.status,
    author_kind: row.author_kind,
    author_label: row.author_label,
    seen_seq: row.seen_seq,
    last_seq: row.last_seq,
    content_seq: row.content_seq,
    origin_thread_id: row.origin_thread_id,
    created_at: row.created_at,
    tags:
      typeof row.tags_json === "string"
        ? (JSON.parse(row.tags_json) as string[])
        : [],
    unread: row.unread === 1,
    unsent: row.unsent === 1,
    delivery,
  };
}

export function queryThreads(
  sql: SqlClient.SqlClient,
  whereClause: string,
  ...params: readonly SqlParam[]
): Effect.Effect<ThreadSummary[]> {
  return Effect.map(
    queryAll<RawThreadRow>(
      sql,
      `${THREAD_SELECT_SQL} WHERE t.status<>'discarded'${whereClause}`,
      ...params,
    ),
    (rows) => rows.map(mapThreadRow),
  );
}

export function requireThread(
  sql: SqlClient.SqlClient,
  threadId: string,
): Effect.Effect<ThreadSummary, CommentryError> {
  return Effect.gen(function* () {
    const thread = (yield* queryThreads(sql, " AND t.id=?", threadId))[0];
    return yield* ensureDefined(thread, "unknown thread");
  });
}

export function readThreadMessages(
  sql: SqlClient.SqlClient,
  threadId: string,
  snapshotSeq?: number,
): Effect.Effect<MessageRecord[]> {
  const cutoffSeq = snapshotSeq ?? null;
  return queryAll<MessageRecord>(
    sql,
    "SELECT * FROM messages WHERE thread_id=? AND (? IS NULL OR seq<=?) ORDER BY seq ASC",
    threadId,
    cutoffSeq,
    cutoffSeq,
  );
}
