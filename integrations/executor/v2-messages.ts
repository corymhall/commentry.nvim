import {
  after,
  agentRuntime,
  asNull,
  boundedText,
  change,
  distinctIds,
  head,
  identifier,
  integer,
  limit,
  pageResult,
  requireThat,
  row,
  visibleThread,
  type Message,
  type MessageInput,
  type Page,
  type Scope,
} from "./v2-core.js";
import {
  anchorGet,
  artifactGet,
  comparisonList,
  threadAnchors,
} from "./v2-evidence.js";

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

export function historyPage(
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
