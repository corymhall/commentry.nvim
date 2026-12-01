import {
  array,
  boolean,
  json,
  jsonSchema,
  mutation,
  number,
  object,
  query,
  router,
  string,
  type Fields,
  type MutationContext,
  type ObjectValue,
  type QueryContext,
  type Schema,
} from "apps";
import * as D from "./deliveries.js";
import * as T from "./threads.js";

export const requirements = {};
type Q = QueryContext<typeof requirements>;
type M = MutationContext<typeof requirements>;

const txt = string({ minLength: 1 }),
  oTxt = txt.optional(),
  oNum = number().optional();
const nTxt = jsonSchema({ type: ["string", "null"] }) as Schema<string | null>;
const nNum = jsonSchema({ type: ["number", "null"] }) as Schema<number | null>;
const nObj = jsonSchema({ type: ["object", "null"] }) as Schema<Record<
  string,
  unknown
> | null>;
const oneOf = <T extends string>(...v: T[]) =>
  jsonSchema({ type: "string", enum: v }) as Schema<T>;
const author = { author_kind: oneOf("human", "agent"), author_label: nTxt };
const scopeIn = {
  scope: oneOf("worktree", "project", "all").optional(),
  repo_key: oTxt,
  worktree_key: oTxt,
  project_id: oTxt,
  worktree_id: oTxt,
};
const checkoutIn = object({
  repo_key: txt,
  worktree_key: txt,
  name: txt,
  worktree_name: oTxt,
});
const capIn = object({
  kind: oneOf("file", "diff", "text", "quote"),
  label: txt,
  media_type: oTxt,
  encoding: oneOf("text", "base64").optional(),
  data: string(),
  path: oTxt,
  first_line: oNum,
  start_offset: oNum,
  end_offset: oNum,
  provenance: json().optional() as Schema<
    Record<string, unknown> | undefined,
    true
  >,
});
const itemIn = {
  body: oTxt,
  draft: boolean().optional(),
  checkout: checkoutIn.optional(),
  project_id: oTxt,
  worktree_id: oTxt,
  origin_thread_id: oTxt,
  captures: array(capIn).optional(),
};
const projOut = object({
  id: txt,
  repo_key: txt,
  name: txt,
  created_at: number(),
});
const threadOut = object({
  id: txt,
  project_id: txt,
  worktree_id: nTxt,
  title: txt,
  status: oneOf("draft", "open", "resolved"),
  ...author,
  seen_seq: number(),
  last_seq: number(),
  content_seq: number(),
  origin_thread_id: nTxt,
  created_at: number(),
  unread: boolean(),
  unsent: boolean(),
  delivery: nObj,
});
const msgOut = object({
  id: txt,
  thread_id: txt,
  seq: number(),
  ...author,
  body: string(),
  reply_to_id: nTxt,
  delivery_id: nTxt,
  created_at: number(),
  edited_at: nNum,
});
const capOut = object({
  id: txt,
  thread_id: txt,
  kind: oneOf("file", "diff", "text", "quote"),
  label: txt,
  media_type: txt,
  digest: txt,
  encoding: oneOf("text", "base64"),
  data: string(),
  path: nTxt,
  first_line: nNum,
  start_offset: nNum,
  end_offset: nNum,
  provenance: nObj,
  seq: number(),
  created_at: number(),
});
const delivOut = object({
  id: txt,
  thread_id: txt,
  trigger_message_id: nTxt,
  instructions: txt,
  mode: oneOf("queue", "steer"),
  state: oneOf("queued", "sent", "working", "completed", "canceled"),
  generation: number(),
  target_session: nTxt,
  result_message_id: nTxt,
  created_seq: number(),
  updated_seq: number(),
});
const sentOut = object({
  thread_id: txt,
  delivery_id: txt,
  generation: number(),
  state: oneOf("queued", "sent"),
  mode: oneOf("queue", "steer"),
  target_session: nTxt,
});
const createdOut = object({
  item_key: txt,
  thread: threadOut,
  message_id: nTxt,
  capture_ids: array(txt),
  project_id: txt,
  worktree_id: nTxt,
});
const threadRes = { thread: threadOut, cursor: number() },
  delivRes = {
    delivery_id: txt,
    thread_id: txt,
    generation: number(),
    cursor: number(),
  };
const bodyOut = { messages: array(msgOut), captures: array(capOut) },
  pageIn = { ...scopeIn, after: oNum, limit: oNum };
const tidIn = { key: txt, thread_id: txt },
  genIn = { key: txt, delivery_id: txt, generation: number() };

const rd = <I extends Fields, O extends Fields>(
  description: string,
  i: I,
  o: O,
  fn: (sql: Q["sql"], args: ObjectValue<I>) => unknown,
) => {
  const output = object(o);
  return query(
    { description, input: object(i), output },
    async (ctx: Q, args) => output.parse(fn(ctx.sql, args)),
  );
};
const wr = <I extends Fields, O extends Fields>(
  description: string,
  i: I,
  o: O,
  fn: (sql: M["sql"], args: ObjectValue<I>) => Promise<unknown>,
) => {
  const output = object(o);
  return mutation(
    { description, input: object(i), output },
    async (ctx: M, args) => output.parse(await fn(ctx.sql, args)),
  );
};

export const inbox = router(
  {
    sync: rd(
      "Sync worktree, project, or all threads with cursor short-circuit.",
      {
        ...pageIn,
        paths_after: oNum,
        after_id: oTxt,
        thread_id: oTxt,
        known_content_seq: oNum,
        include_resolved: boolean().optional(),
      },
      {
        unchanged: boolean(),
        cursor: number(),
        project: nObj.optional(),
        worktree: nObj.optional(),
        projects: array(projOut).optional(),
        threads: array(threadOut).optional(),
        next: nTxt.optional(),
        changed_paths: array(txt).optional(),
        thread: object({ summary: threadOut, ...bodyOut }).optional(),
      },
      T.inboxSync,
    ),
    thread: rd(
      "Read a thread summary, messages, and captures at a snapshot.",
      { thread_id: txt, snapshot: oNum },
      { thread: threadOut, ...bodyOut, snapshot: number() },
      T.inboxThread,
    ),
    locations: rd(
      "Read file-backed captures for a worktree or project.",
      { ...pageIn, path: oTxt },
      {
        items: array(
          object({
            thread_id: txt,
            title: txt,
            status: oneOf("draft", "open", "resolved"),
            unread: boolean(),
            unsent: boolean(),
            created_at: number(),
            latest_message: nObj,
            capture: capOut,
          }),
        ),
        cursor: number(),
        has_more: boolean(),
        snapshot: number(),
      },
      T.inboxLocations,
    ),
    changes: rd(
      "Page committed changes after a sequence cursor.",
      { ...pageIn, thread_id: oTxt },
      {
        items: array(
          object({
            seq: number(),
            project_id: nTxt,
            worktree_id: nTxt,
            thread_id: nTxt,
            kind: txt,
            record_id: txt,
            at: number(),
          }),
        ),
        cursor: number(),
        has_more: boolean(),
      },
      T.inboxChanges,
    ),
  },
  {
    title: "Inbox",
    description: "Read worktree, project, and cross-project inbox state.",
  },
);

export const threads = router(
  {
    create: wr(
      "Create one or up to 25 threads with optional drafts and captures.",
      {
        key: txt,
        agent_runtime: oTxt,
        title: oTxt,
        ...itemIn,
        items: array(
          object({ item_key: txt, title: txt, ...itemIn }),
        ).optional(),
      },
      {
        cursor: number(),
        thread: threadOut.optional(),
        message_id: nTxt.optional(),
        capture_ids: array(txt).optional(),
        project_id: oTxt,
        worktree_id: nTxt.optional(),
        items: array(createdOut).optional(),
      },
      T.threadsCreate,
    ),
    edit_draft: wr(
      "Update title and opening message of a draft thread.",
      { ...tidIn, title: txt, body: txt },
      { ...threadRes, message_id: txt },
      T.threadsEditDraft,
    ),
    discard_draft: wr(
      "Discard a draft thread without deleting blobs or captures.",
      tidIn,
      { thread_id: txt, cursor: number() },
      T.threadsDiscardDraft,
    ),
    reply: wr(
      "Append an immutable message and optional captures.",
      {
        ...tidIn,
        body: txt,
        reply_to_id: oTxt,
        agent_runtime: oTxt,
        captures: array(capIn).optional(),
      },
      { message: msgOut, capture_ids: array(txt), ...threadRes },
      T.threadsReply,
    ),
    read_state: wr(
      "Advance seen_seq or toggle explicit unread state.",
      { ...tidIn, seen_seq: oNum, unread: boolean().optional() },
      threadRes,
      T.threadsReadState,
    ),
    resolve: wr(
      "Mark a thread resolved or reopen it.",
      { ...tidIn, resolved: boolean() },
      threadRes,
      T.threadsResolve,
    ),
  },
  {
    title: "Threads",
    description: "Create, draft, reply to, read-mark, and resolve threads.",
  },
);

export const deliveries = router(
  {
    send: wr(
      "Queue or send deliveries for one thread or ready threads in scope.",
      {
        key: txt,
        ...scopeIn,
        thread_id: oTxt,
        thread_ids: array(txt).optional(),
        include_drafts: boolean().optional(),
        instructions: oTxt,
        mode: oneOf("queue", "steer").optional(),
        target_session: oTxt,
      },
      {
        items: array(sentOut),
        skipped_thread_ids: array(txt),
        cursor: number(),
      },
      D.deliveriesSend,
    ),
    deliver_queued: wr(
      "Mark queued deliveries sent to target_session.",
      {
        key: txt,
        ...scopeIn,
        target_session: txt,
        mode: oneOf("queue", "steer").optional(),
        delivery_id: oTxt,
        thread_id: oTxt,
      },
      { items: array(sentOut), cursor: number() },
      D.deliveriesDeliverQueued,
    ),
    cancel: wr(
      "Cancel an open delivery.",
      {
        key: txt,
        delivery_id: oTxt,
        thread_id: oTxt,
        queued_only: boolean().optional(),
      },
      { delivery_id: txt, thread_id: txt, cursor: number() },
      D.deliveriesCancel,
    ),
    get: rd(
      "Fetch a delivery with pinned thread messages and captures.",
      { delivery_id: txt },
      { delivery: delivOut, thread: threadOut, ...bodyOut },
      D.deliveriesGet,
    ),
    ack: wr(
      "Acknowledge an active delivery generation.",
      genIn,
      { ...delivRes, state: oneOf("working") },
      D.deliveriesAck,
    ),
    finish: wr(
      "Save the agent answer and complete the delivery.",
      { ...genIn, body: txt, harness: oTxt },
      { ...delivRes, state: oneOf("completed"), message: msgOut },
      D.deliveriesFinish,
    ),
  },
  {
    title: "Deliveries",
    description:
      "Queue, send, cancel, pick up, acknowledge, and complete deliveries.",
  },
);
