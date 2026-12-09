import { Effect, Schema } from "effect";
import { Tool, Toolkit } from "effect/ai";
import { SqlClient } from "effect/sql";
import { CommentryError } from "./core.ts";
import * as deliveriesStore from "./deliveries.ts";
import * as inboxStore from "./inbox.ts";
import * as threadsStore from "./threads.ts";

const nonEmptyString = Schema.String.check(Schema.isMinLength(1));
const optionalNonEmptyString = Schema.optionalKey(nonEmptyString);
const optionalFinite = Schema.optionalKey(Schema.Finite);
const optionalBoolean = Schema.optionalKey(Schema.Boolean);

const deliveryModeSchema = Schema.Literals(["queue", "steer"]);
const deliveryModeOption = Schema.optionalKey(deliveryModeSchema);
const scopeKindSchema = Schema.Literals([
  "worktree",
  "project",
  "global",
  "all",
]);

const scopeFields = {
  scope: Schema.optionalKey(scopeKindSchema),
  unassigned_only: optionalBoolean,
  repo_key: optionalNonEmptyString,
  worktree_key: optionalNonEmptyString,
  project_id: optionalNonEmptyString,
  worktree_id: optionalNonEmptyString,
};

const scopeInputSchema = Schema.Struct(scopeFields);
export type ScopeInput = typeof scopeInputSchema.Type;

const checkoutInput = Schema.Struct({
  repo_key: nonEmptyString,
  worktree_key: nonEmptyString,
  name: nonEmptyString,
  worktree_name: optionalNonEmptyString,
});
export type CheckoutInput = typeof checkoutInput.Type;

const captureKindSchema = Schema.Literals(["file", "diff", "text", "quote"]);
const captureEncodingSchema = Schema.Literals(["text", "base64"]);

const captureInput = Schema.Struct({
  kind: captureKindSchema,
  label: nonEmptyString,
  media_type: optionalNonEmptyString,
  encoding: Schema.optionalKey(captureEncodingSchema),
  data: Schema.String,
  path: optionalNonEmptyString,
  first_line: optionalFinite,
  start_offset: optionalFinite,
  end_offset: optionalFinite,
  provenance: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});
export type CaptureInput = typeof captureInput.Type;

const threadItemFields = {
  body: optionalNonEmptyString,
  draft: optionalBoolean,
  global: optionalBoolean,
  project_only: optionalBoolean,
  checkout: Schema.optionalKey(checkoutInput),
  project_id: optionalNonEmptyString,
  worktree_id: optionalNonEmptyString,
  origin_thread_id: optionalNonEmptyString,
  tags: Schema.optionalKey(Schema.Array(nonEmptyString)),
  captures: Schema.optionalKey(Schema.Array(captureInput)),
};

const pageFields = {
  ...scopeFields,
  after: optionalFinite,
  limit: optionalFinite,
};

const threadWriteFields = {
  key: nonEmptyString,
  thread_id: nonEmptyString,
};

const deliveryGenerationFields = {
  key: nonEmptyString,
  delivery_id: nonEmptyString,
  generation: Schema.Finite,
};

const inputs = {
  sync: Schema.Struct({
    ...pageFields,
    paths_after: optionalFinite,
    after_id: optionalNonEmptyString,
    thread_id: optionalNonEmptyString,
    known_content_seq: optionalFinite,
    include_resolved: optionalBoolean,
    tag: optionalNonEmptyString,
    tags: Schema.optionalKey(Schema.Array(nonEmptyString)),
  }),
  thread: Schema.Struct({
    thread_id: nonEmptyString,
    snapshot: optionalFinite,
  }),
  locations: Schema.Struct({
    ...pageFields,
    path: optionalNonEmptyString,
  }),
  changes: Schema.Struct({
    ...pageFields,
    thread_id: optionalNonEmptyString,
  }),
  create: Schema.Struct({
    key: nonEmptyString,
    agent_runtime: optionalNonEmptyString,
    title: optionalNonEmptyString,
    ...threadItemFields,
    items: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          item_key: nonEmptyString,
          title: nonEmptyString,
          ...threadItemFields,
        }),
      ),
    ),
  }),
  edit_draft: Schema.Struct({
    ...threadWriteFields,
    title: nonEmptyString,
    body: nonEmptyString,
  }),
  discard_draft: Schema.Struct(threadWriteFields),
  reply: Schema.Struct({
    ...threadWriteFields,
    body: nonEmptyString,
    reply_to_id: optionalNonEmptyString,
    agent_runtime: optionalNonEmptyString,
    captures: Schema.optionalKey(Schema.Array(captureInput)),
  }),
  read_state: Schema.Struct({
    ...threadWriteFields,
    seen_seq: optionalFinite,
    unread: optionalBoolean,
  }),
  resolve: Schema.Struct({
    ...threadWriteFields,
    resolved: Schema.Boolean,
  }),
  organize: Schema.Struct({
    ...threadWriteFields,
    global: optionalBoolean,
    checkout: Schema.optionalKey(checkoutInput),
    project_only: optionalBoolean,
    project_id: optionalNonEmptyString,
    worktree_id: optionalNonEmptyString,
    tags: Schema.optionalKey(Schema.Array(nonEmptyString)),
    add_tags: Schema.optionalKey(Schema.Array(nonEmptyString)),
    remove_tags: Schema.optionalKey(Schema.Array(nonEmptyString)),
  }),
  send: Schema.Struct({
    key: nonEmptyString,
    ...scopeFields,
    thread_id: optionalNonEmptyString,
    thread_ids: Schema.optionalKey(Schema.Array(nonEmptyString)),
    include_drafts: optionalBoolean,
    instructions: optionalNonEmptyString,
    mode: deliveryModeOption,
    target_session: optionalNonEmptyString,
  }),
  deliver_queued: Schema.Struct({
    key: nonEmptyString,
    ...scopeFields,
    target_session: nonEmptyString,
    mode: deliveryModeOption,
    delivery_id: optionalNonEmptyString,
    thread_id: optionalNonEmptyString,
  }),
  cancel: Schema.Struct({
    key: nonEmptyString,
    delivery_id: optionalNonEmptyString,
    thread_id: optionalNonEmptyString,
    generation: optionalFinite,
    queued_only: optionalBoolean,
  }),
  get: Schema.Struct({
    delivery_id: nonEmptyString,
  }),
  ack: Schema.Struct(deliveryGenerationFields),
  finish: Schema.Struct({
    ...deliveryGenerationFields,
    body: nonEmptyString,
    harness: optionalNonEmptyString,
  }),
};

export type ToolInput<Key extends keyof typeof inputs> =
  (typeof inputs)[Key]["Type"];

const nullableString = Schema.NullOr(Schema.String);
const nullableNumber = Schema.NullOr(Schema.Finite);

const authorKindSchema = Schema.Literals(["human", "agent"]);
const threadStatusSchema = Schema.Literals(["draft", "open", "resolved"]);
const activeDeliveryStateSchema = Schema.Literals([
  "queued",
  "sent",
  "working",
]);
const deliveryStateSchema = Schema.Literals([
  "queued",
  "sent",
  "working",
  "completed",
  "canceled",
]);
const dispatchDeliveryStateSchema = Schema.Literals(["queued", "sent"]);

const projectShape = Schema.Struct({
  id: nonEmptyString,
  repo_key: nonEmptyString,
  name: nonEmptyString,
  created_at: Schema.Finite,
});

const worktreeShape = Schema.Struct({
  id: nonEmptyString,
  project_id: nonEmptyString,
  worktree_key: nonEmptyString,
  name: nonEmptyString,
  created_at: Schema.Finite,
});

const activeDeliveryShape = Schema.Struct({
  id: nonEmptyString,
  state: activeDeliveryStateSchema,
  generation: Schema.Finite,
  mode: deliveryModeSchema,
  target_session: nullableString,
});

const threadSummaryShape = Schema.Struct({
  id: nonEmptyString,
  project_id: nullableString,
  worktree_id: nullableString,
  title: nonEmptyString,
  status: threadStatusSchema,
  author_kind: authorKindSchema,
  author_label: nullableString,
  seen_seq: Schema.Finite,
  last_seq: Schema.Finite,
  content_seq: Schema.Finite,
  origin_thread_id: nullableString,
  created_at: Schema.Finite,
  tags: Schema.Array(nonEmptyString),
  unread: Schema.Boolean,
  unsent: Schema.Boolean,
  delivery: Schema.NullOr(activeDeliveryShape),
});

const messageShape = Schema.Struct({
  id: nonEmptyString,
  thread_id: nonEmptyString,
  seq: Schema.Finite,
  author_kind: authorKindSchema,
  author_label: nullableString,
  body: nonEmptyString,
  reply_to_id: nullableString,
  delivery_id: nullableString,
  created_at: Schema.Finite,
  edited_at: nullableNumber,
});

const captureShape = Schema.Struct({
  id: nonEmptyString,
  thread_id: nonEmptyString,
  kind: captureKindSchema,
  label: nonEmptyString,
  media_type: nonEmptyString,
  digest: nonEmptyString,
  encoding: captureEncodingSchema,
  data: Schema.String,
  path: nullableString,
  first_line: nullableNumber,
  start_offset: nullableNumber,
  end_offset: nullableNumber,
  provenance: Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)),
  seq: Schema.Finite,
  created_at: Schema.Finite,
});

const prefetchedThreadShape = Schema.Struct({
  summary: threadSummaryShape,
  messages: Schema.Array(messageShape),
  captures: Schema.Array(captureShape),
});

const latestMessagePreviewShape = Schema.Struct({
  author_kind: authorKindSchema,
  author_label: nullableString,
  body: nonEmptyString,
});

const locationItemShape = Schema.Struct({
  thread_id: nonEmptyString,
  title: nonEmptyString,
  status: threadStatusSchema,
  unread: Schema.Boolean,
  unsent: Schema.Boolean,
  created_at: Schema.Finite,
  latest_message: Schema.NullOr(latestMessagePreviewShape),
  capture: captureShape,
});

const changeRecordShape = Schema.Struct({
  seq: Schema.Finite,
  project_id: nullableString,
  worktree_id: nullableString,
  thread_id: nullableString,
  kind: nonEmptyString,
  record_id: nonEmptyString,
  at: Schema.Finite,
});

const createdThreadFields = {
  thread: threadSummaryShape,
  message_id: nullableString,
  capture_ids: Schema.Array(nonEmptyString),
  project_id: nullableString,
  worktree_id: nullableString,
};

const optionalCreatedThreadFields = {
  thread: Schema.optionalKey(threadSummaryShape),
  message_id: Schema.optionalKey(nullableString),
  capture_ids: Schema.optionalKey(Schema.Array(nonEmptyString)),
  project_id: Schema.optionalKey(nullableString),
  worktree_id: Schema.optionalKey(nullableString),
};

const batchCreatedThreadItemShape = Schema.Struct({
  item_key: nonEmptyString,
  ...createdThreadFields,
});

const deliveryDispatchItemShape = Schema.Struct({
  thread_id: nonEmptyString,
  delivery_id: nonEmptyString,
  generation: Schema.Finite,
  state: dispatchDeliveryStateSchema,
  mode: deliveryModeSchema,
  target_session: nullableString,
});

const deliveryRecordShape = Schema.Struct({
  id: nonEmptyString,
  thread_id: nonEmptyString,
  trigger_message_id: nullableString,
  instructions: nonEmptyString,
  mode: deliveryModeSchema,
  state: deliveryStateSchema,
  generation: Schema.Finite,
  target_session: nullableString,
  result_message_id: nullableString,
  created_seq: Schema.Finite,
  updated_seq: Schema.Finite,
  snapshot_seq: Schema.Finite,
});

const outputs = {
  sync: Schema.Struct({
    unchanged: Schema.Boolean,
    cursor: Schema.Finite,
    project: Schema.optionalKey(Schema.NullOr(projectShape)),
    worktree: Schema.optionalKey(Schema.NullOr(worktreeShape)),
    projects: Schema.optionalKey(Schema.Array(projectShape)),
    worktrees: Schema.optionalKey(Schema.Array(worktreeShape)),
    tags: Schema.optionalKey(Schema.Array(nonEmptyString)),
    threads: Schema.optionalKey(Schema.Array(threadSummaryShape)),
    next: Schema.optionalKey(nullableString),
    changed_paths: Schema.optionalKey(Schema.Array(nonEmptyString)),
    thread: Schema.optionalKey(prefetchedThreadShape),
  }),
  thread: Schema.Struct({
    thread: threadSummaryShape,
    messages: Schema.Array(messageShape),
    captures: Schema.Array(captureShape),
    snapshot: Schema.Finite,
  }),
  locations: Schema.Struct({
    items: Schema.Array(locationItemShape),
    cursor: Schema.Finite,
    has_more: Schema.Boolean,
    snapshot: Schema.Finite,
  }),
  changes: Schema.Struct({
    items: Schema.Array(changeRecordShape),
    cursor: Schema.Finite,
    has_more: Schema.Boolean,
  }),
  create: Schema.Struct({
    ...optionalCreatedThreadFields,
    items: Schema.optionalKey(Schema.Array(batchCreatedThreadItemShape)),
    cursor: Schema.Finite,
  }),
  edit_draft: Schema.Struct({
    thread: threadSummaryShape,
    message_id: nonEmptyString,
    cursor: Schema.Finite,
  }),
  discard_draft: Schema.Struct({
    thread_id: nonEmptyString,
    cursor: Schema.Finite,
  }),
  reply: Schema.Struct({
    message: messageShape,
    capture_ids: Schema.Array(nonEmptyString),
    thread: threadSummaryShape,
    cursor: Schema.Finite,
  }),
  read_state: Schema.Struct({
    thread: threadSummaryShape,
    cursor: Schema.Finite,
  }),
  resolve: Schema.Struct({
    thread: threadSummaryShape,
    cursor: Schema.Finite,
  }),
  organize: Schema.Struct({
    thread: threadSummaryShape,
    cursor: Schema.Finite,
  }),
  send: Schema.Struct({
    items: Schema.Array(deliveryDispatchItemShape),
    skipped_thread_ids: Schema.Array(nonEmptyString),
    cursor: Schema.Finite,
  }),
  deliver_queued: Schema.Struct({
    items: Schema.Array(deliveryDispatchItemShape),
    cursor: Schema.Finite,
  }),
  cancel: Schema.Struct({
    delivery_id: nonEmptyString,
    thread_id: nonEmptyString,
    cursor: Schema.Finite,
  }),
  get: Schema.Struct({
    delivery: deliveryRecordShape,
    thread: threadSummaryShape,
    messages: Schema.Array(messageShape),
    captures: Schema.Array(captureShape),
  }),
  ack: Schema.Struct({
    delivery_id: nonEmptyString,
    thread_id: nonEmptyString,
    generation: Schema.Finite,
    state: Schema.Literals(["working"]),
    delivery: deliveryRecordShape,
    thread: threadSummaryShape,
    messages: Schema.Array(messageShape),
    captures: Schema.Array(captureShape),
    cursor: Schema.Finite,
  }),
  finish: Schema.Struct({
    delivery_id: nonEmptyString,
    thread_id: nonEmptyString,
    generation: Schema.Finite,
    state: Schema.Literals(["completed"]),
    message: messageShape,
    cursor: Schema.Finite,
  }),
};

const InboxSync = Tool.make("inbox.sync", {
  description: "Sync worktree, project, global, or all threads.",
  parameters: inputs.sync,
  success: outputs.sync,
  failure: CommentryError,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Strict, true);

const InboxThread = Tool.make("inbox.thread", {
  description: "Read one thread, messages, and captures.",
  parameters: inputs.thread,
  success: outputs.thread,
  failure: CommentryError,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Strict, true);

const InboxLocations = Tool.make("inbox.locations", {
  description: "Read file-backed captures in scope.",
  parameters: inputs.locations,
  success: outputs.locations,
  failure: CommentryError,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Strict, true);

const InboxChanges = Tool.make("inbox.changes", {
  description: "Page committed changes after cursor.",
  parameters: inputs.changes,
  success: outputs.changes,
  failure: CommentryError,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Strict, true);

const ThreadsCreate = Tool.make("threads.create", {
  description: "Create one or up to 25 threads.",
  parameters: inputs.create,
  success: outputs.create,
  failure: CommentryError,
})
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.Strict, true);

const ThreadsEditDraft = Tool.make("threads.edit_draft", {
  description: "Update title and opening message of a draft.",
  parameters: inputs.edit_draft,
  success: outputs.edit_draft,
  failure: CommentryError,
})
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.Strict, true);

const ThreadsDiscardDraft = Tool.make("threads.discard_draft", {
  description: "Discard a draft thread.",
  parameters: inputs.discard_draft,
  success: outputs.discard_draft,
  failure: CommentryError,
})
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.Strict, true);

const ThreadsReply = Tool.make("threads.reply", {
  description: "Append a message and optional captures.",
  parameters: inputs.reply,
  success: outputs.reply,
  failure: CommentryError,
})
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.Strict, true);

const ThreadsReadState = Tool.make("threads.read_state", {
  description: "Advance seen_seq or toggle unread.",
  parameters: inputs.read_state,
  success: outputs.read_state,
  failure: CommentryError,
})
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.Strict, true);

const ThreadsResolve = Tool.make("threads.resolve", {
  description: "Resolve or reopen a thread.",
  parameters: inputs.resolve,
  success: outputs.resolve,
  failure: CommentryError,
})
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.Strict, true);

const ThreadsOrganize = Tool.make("threads.organize", {
  description: "Move a thread between scopes and/or update its tags.",
  parameters: inputs.organize,
  success: outputs.organize,
  failure: CommentryError,
})
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.Strict, true);

const DeliveriesSend = Tool.make("deliveries.send", {
  description: "Queue or send deliveries.",
  parameters: inputs.send,
  success: outputs.send,
  failure: CommentryError,
})
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.Strict, true);

const DeliveriesDeliverQueued = Tool.make("deliveries.deliver_queued", {
  description: "Mark queued deliveries sent.",
  parameters: inputs.deliver_queued,
  success: outputs.deliver_queued,
  failure: CommentryError,
})
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.Strict, true);

const DeliveriesCancel = Tool.make("deliveries.cancel", {
  description: "Cancel an open delivery.",
  parameters: inputs.cancel,
  success: outputs.cancel,
  failure: CommentryError,
})
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.Strict, true);

const DeliveriesGet = Tool.make("deliveries.get", {
  description: "Fetch delivery with pinned messages and captures.",
  parameters: inputs.get,
  success: outputs.get,
  failure: CommentryError,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Strict, true);

const DeliveriesAck = Tool.make("deliveries.ack", {
  description:
    "Acknowledge an active delivery generation and return pinned messages and captures.",
  parameters: inputs.ack,
  success: outputs.ack,
  failure: CommentryError,
})
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.Strict, true);

const DeliveriesFinish = Tool.make("deliveries.finish", {
  description: "Save agent answer and complete delivery.",
  parameters: inputs.finish,
  success: outputs.finish,
  failure: CommentryError,
})
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.Strict, true);

export const CommentryTools = Toolkit.make(
  InboxSync,
  InboxThread,
  InboxLocations,
  InboxChanges,
  ThreadsCreate,
  ThreadsEditDraft,
  ThreadsDiscardDraft,
  ThreadsReply,
  ThreadsReadState,
  ThreadsResolve,
  ThreadsOrganize,
  DeliveriesSend,
  DeliveriesDeliverQueued,
  DeliveriesCancel,
  DeliveriesGet,
  DeliveriesAck,
  DeliveriesFinish,
);

export const CommentryToolsLive = CommentryTools.toLayer(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return {
      "inbox.sync": (args) => inboxStore.inboxSync(sql, args),
      "inbox.thread": (args) => inboxStore.inboxThread(sql, args),
      "inbox.locations": (args) => inboxStore.inboxLocations(sql, args),
      "inbox.changes": (args) => inboxStore.inboxChanges(sql, args),
      "threads.create": (args) => threadsStore.threadsCreate(sql, args),
      "threads.edit_draft": (args) => threadsStore.threadsEditDraft(sql, args),
      "threads.discard_draft": (args) =>
        threadsStore.threadsDiscardDraft(sql, args),
      "threads.reply": (args) => threadsStore.threadsReply(sql, args),
      "threads.read_state": (args) => threadsStore.threadsReadState(sql, args),
      "threads.resolve": (args) => threadsStore.threadsResolve(sql, args),
      "threads.organize": (args) => threadsStore.threadsOrganize(sql, args),
      "deliveries.send": (args) => deliveriesStore.deliveriesSend(sql, args),
      "deliveries.deliver_queued": (args) =>
        deliveriesStore.deliveriesDeliverQueued(sql, args),
      "deliveries.cancel": (args) =>
        deliveriesStore.deliveriesCancel(sql, args),
      "deliveries.get": (args) => deliveriesStore.deliveriesGet(sql, args),
      "deliveries.ack": (args) => deliveriesStore.deliveriesAck(sql, args),
      "deliveries.finish": (args) =>
        deliveriesStore.deliveriesFinish(sql, args),
    };
  }),
);
