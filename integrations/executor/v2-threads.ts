import {
  after,
  agentRuntime,
  asNull,
  boundedText,
  change,
  collect,
  distinctIds,
  head,
  identifier,
  integer,
  limit,
  memberList,
  registerCheckout,
  requireThat,
  row,
  visibleThread,
  type Checkout,
  type MessageInput,
  type Row,
  type Scope,
  type ThreadSummary,
} from "./v2-core.js";
import { anchorGet, attachThread } from "./v2-evidence.js";
import {
  edit,
  inboxEvidence,
  messageGet,
  messageList,
  messageRevision,
  post,
  recentMessages,
} from "./v2-messages.js";

export type ThreadInput = {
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

export function draftMessage(ctx: Scope, thread: string, expected?: string) {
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
    AND (c.actor_id<>viewer.actor
      OR c.kind='request.completed'
      OR (c.kind='thread.created' AND t.agent_runtime IS NOT NULL)
      OR (c.kind IN ('message.posted','message.revised') AND exists(
        SELECT 1 FROM v2_messages m
        WHERE (m.workspace_id,m.id)=(c.workspace_id,c.record_id)
          AND m.agent_runtime IS NOT NULL)))
    AND c.seq>coalesce((SELECT r.seen FROM v2_read_positions r
     WHERE (r.workspace_id,r.thread_id,r.actor_id)=(t.workspace_id,t.id,viewer.actor)),0))) AS unread,
  coalesce((SELECT NOT EXISTS(SELECT 1 FROM v2_requests w
      WHERE w.workspace_id=t.workspace_id AND w.thread_id=t.id AND w.state<>'canceled'
      AND w.trigger_revision_id=(SELECT r.id FROM v2_message_revisions r
        WHERE (r.workspace_id,r.message_id)=(m.workspace_id,m.id) ORDER BY r.seq DESC LIMIT 1))
    FROM v2_messages m WHERE (m.workspace_id,m.thread_id,m.actor_id)=(t.workspace_id,t.id,viewer.actor)
      AND m.agent_runtime IS NULL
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
  const viewerInfo = { actor_id: ctx.actor, role: ctx.role };
  const since =
    input.paths_after === undefined
      ? undefined
      : integer(input.paths_after, 0, current, "paths_after");
  const result = {
    catalog,
    viewer: viewerInfo,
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
  const viewerInfo = { actor_id: ctx.actor, role: ctx.role };
  return {
    history,
    viewer: viewerInfo,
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
