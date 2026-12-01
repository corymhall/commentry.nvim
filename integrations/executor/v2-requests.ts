import {
  after,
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
  type Attempt,
  type MessageInput,
  type Page,
  type RequestRow,
  type Row,
  type Scope,
  type Thread,
} from "./v2-core.js";
import {
  historyPage,
  messageGet,
  messageRevision,
  post,
} from "./v2-messages.js";
import { draftMessage } from "./v2-threads.js";

export type RequestInput = {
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
     AND m.agent_runtime IS NULL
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
       AND m.agent_runtime IS NULL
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
