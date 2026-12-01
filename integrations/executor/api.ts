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
  type Infer,
  type MutationContext,
  type QueryContext,
  type Schema,
} from "apps";
import * as D from "./deliveries.js";
import * as I from "./inbox.js";
import * as T from "./threads.js";

export const requirements = {};
type Q = QueryContext<typeof requirements>;
type M = MutationContext<typeof requirements>;

const txt = string({ minLength: 1 }),
  oTxt = txt.optional(),
  oNum = number().optional();
const oneOf = <T extends string>(...v: T[]) =>
  jsonSchema({ type: "string", enum: v }) as Schema<T>;
const modeOpt = oneOf("queue", "steer").optional();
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
const pageIn = { ...scopeIn, after: oNum, limit: oNum };
const tidIn = { key: txt, thread_id: txt },
  genIn = { key: txt, delivery_id: txt, generation: number() };

const inputs = {
  sync: object({
    ...pageIn,
    paths_after: oNum,
    after_id: oTxt,
    thread_id: oTxt,
    known_content_seq: oNum,
    include_resolved: boolean().optional(),
  }),
  thread: object({ thread_id: txt, snapshot: oNum }),
  locations: object({ ...pageIn, path: oTxt }),
  changes: object({ ...pageIn, thread_id: oTxt }),
  create: object({
    key: txt,
    agent_runtime: oTxt,
    title: oTxt,
    ...itemIn,
    items: array(object({ item_key: txt, title: txt, ...itemIn })).optional(),
  }),
  edit_draft: object({ ...tidIn, title: txt, body: txt }),
  discard_draft: object(tidIn),
  reply: object({
    ...tidIn,
    body: txt,
    reply_to_id: oTxt,
    agent_runtime: oTxt,
    captures: array(capIn).optional(),
  }),
  read_state: object({
    ...tidIn,
    seen_seq: oNum,
    unread: boolean().optional(),
  }),
  resolve: object({ ...tidIn, resolved: boolean() }),
  send: object({
    key: txt,
    ...scopeIn,
    thread_id: oTxt,
    thread_ids: array(txt).optional(),
    include_drafts: boolean().optional(),
    instructions: oTxt,
    mode: modeOpt,
    target_session: oTxt,
  }),
  deliver_queued: object({
    key: txt,
    ...scopeIn,
    target_session: txt,
    mode: modeOpt,
    delivery_id: oTxt,
    thread_id: oTxt,
  }),
  cancel: object({
    key: txt,
    delivery_id: oTxt,
    thread_id: oTxt,
    queued_only: boolean().optional(),
  }),
  get: object({ delivery_id: txt }),
  ack: object(genIn),
  finish: object({ ...genIn, body: txt, harness: oTxt }),
};

export type In<K extends keyof typeof inputs> = Infer<(typeof inputs)[K]>;
export type CheckoutIn = Infer<typeof checkoutIn>;
export type CaptureIn = Infer<typeof capIn>;

const rd = <A, O>(
  input: Schema<A>,
  description: string,
  fn: (sql: Q["sql"], args: A) => O,
) => query({ description, input }, async (ctx: Q, args) => fn(ctx.sql, args));
const wr = <A, O>(
  input: Schema<A>,
  description: string,
  fn: (sql: M["sql"], args: A) => Promise<O>,
) => mutation({ description, input }, (ctx: M, args) => fn(ctx.sql, args));

export const inbox = router(
  {
    sync: rd(
      inputs.sync,
      "Sync worktree, project, or all threads.",
      I.inboxSync,
    ),
    thread: rd(
      inputs.thread,
      "Read one thread, messages, and captures.",
      I.inboxThread,
    ),
    locations: rd(
      inputs.locations,
      "Read file-backed captures in scope.",
      I.inboxLocations,
    ),
    changes: rd(
      inputs.changes,
      "Page committed changes after cursor.",
      I.inboxChanges,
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
      inputs.create,
      "Create one or up to 25 threads.",
      T.threadsCreate,
    ),
    edit_draft: wr(
      inputs.edit_draft,
      "Update title and opening message of a draft.",
      T.threadsEditDraft,
    ),
    discard_draft: wr(
      inputs.discard_draft,
      "Discard a draft thread.",
      T.threadsDiscardDraft,
    ),
    reply: wr(
      inputs.reply,
      "Append a message and optional captures.",
      T.threadsReply,
    ),
    read_state: wr(
      inputs.read_state,
      "Advance seen_seq or toggle unread.",
      T.threadsReadState,
    ),
    resolve: wr(
      inputs.resolve,
      "Resolve or reopen a thread.",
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
    send: wr(inputs.send, "Queue or send deliveries.", D.deliveriesSend),
    deliver_queued: wr(
      inputs.deliver_queued,
      "Mark queued deliveries sent.",
      D.deliveriesDeliverQueued,
    ),
    cancel: wr(inputs.cancel, "Cancel an open delivery.", D.deliveriesCancel),
    get: rd(
      inputs.get,
      "Fetch delivery with pinned messages and captures.",
      D.deliveriesGet,
    ),
    ack: wr(
      inputs.ack,
      "Acknowledge an active delivery generation.",
      D.deliveriesAck,
    ),
    finish: wr(
      inputs.finish,
      "Save agent answer and complete delivery.",
      D.deliveriesFinish,
    ),
  },
  {
    title: "Deliveries",
    description: "Queue, send, cancel, pick up, ack, and complete deliveries.",
  },
);
