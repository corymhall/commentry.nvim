import {
  array,
  boolean,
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
import * as deliveriesStore from "./deliveries.js";
import * as inboxStore from "./inbox.js";
import * as threadsStore from "./threads.js";

export const requirements = {};

type AppQueryContext = QueryContext<typeof requirements>;
type AppMutationContext = MutationContext<typeof requirements>;

const nonEmptyString = string({ minLength: 1 });
const optionalNonEmptyString = nonEmptyString.optional();
const optionalNumber = number().optional();

function stringEnum<T extends string>(...values: T[]): Schema<T> {
  return jsonSchema({ type: "string", enum: values }) as Schema<T>;
}

const deliveryModeOption = stringEnum("queue", "steer").optional();

const scopeFields = {
  scope: stringEnum("worktree", "project", "global", "all").optional(),
  unassigned_only: boolean().optional(),
  repo_key: optionalNonEmptyString,
  worktree_key: optionalNonEmptyString,
  project_id: optionalNonEmptyString,
  worktree_id: optionalNonEmptyString,
};

const checkoutInput = object({
  repo_key: nonEmptyString,
  worktree_key: nonEmptyString,
  name: nonEmptyString,
  worktree_name: optionalNonEmptyString,
});

const captureInput = object({
  kind: stringEnum("file", "diff", "text", "quote"),
  label: nonEmptyString,
  media_type: optionalNonEmptyString,
  encoding: stringEnum("text", "base64").optional(),
  data: string(),
  path: optionalNonEmptyString,
  first_line: optionalNumber,
  start_offset: optionalNumber,
  end_offset: optionalNumber,
  provenance: jsonSchema({ type: "object" }).optional() as Schema<
    Record<string, unknown> | undefined,
    true
  >,
});

const threadItemFields = {
  body: optionalNonEmptyString,
  draft: boolean().optional(),
  global: boolean().optional(),
  project_only: boolean().optional(),
  checkout: checkoutInput.optional(),
  project_id: optionalNonEmptyString,
  worktree_id: optionalNonEmptyString,
  origin_thread_id: optionalNonEmptyString,
  tags: array(nonEmptyString).optional(),
  captures: array(captureInput).optional(),
};

const pageFields = {
  ...scopeFields,
  after: optionalNumber,
  limit: optionalNumber,
};

const threadWriteFields = {
  key: nonEmptyString,
  thread_id: nonEmptyString,
};

const deliveryGenerationFields = {
  key: nonEmptyString,
  delivery_id: nonEmptyString,
  generation: number(),
};

const inputs = {
  sync: object({
    ...pageFields,
    paths_after: optionalNumber,
    after_id: optionalNonEmptyString,
    thread_id: optionalNonEmptyString,
    known_content_seq: optionalNumber,
    include_resolved: boolean().optional(),
    tag: optionalNonEmptyString,
    tags: array(nonEmptyString).optional(),
  }),
  thread: object({
    thread_id: nonEmptyString,
    snapshot: optionalNumber,
  }),
  locations: object({
    ...pageFields,
    path: optionalNonEmptyString,
  }),
  changes: object({
    ...pageFields,
    thread_id: optionalNonEmptyString,
  }),
  create: object({
    key: nonEmptyString,
    agent_runtime: optionalNonEmptyString,
    title: optionalNonEmptyString,
    ...threadItemFields,
    items: array(
      object({
        item_key: nonEmptyString,
        title: nonEmptyString,
        ...threadItemFields,
      }),
    ).optional(),
  }),
  edit_draft: object({
    ...threadWriteFields,
    title: nonEmptyString,
    body: nonEmptyString,
  }),
  discard_draft: object(threadWriteFields),
  reply: object({
    ...threadWriteFields,
    body: nonEmptyString,
    reply_to_id: optionalNonEmptyString,
    agent_runtime: optionalNonEmptyString,
    captures: array(captureInput).optional(),
  }),
  read_state: object({
    ...threadWriteFields,
    seen_seq: optionalNumber,
    unread: boolean().optional(),
  }),
  resolve: object({
    ...threadWriteFields,
    resolved: boolean(),
  }),
  organize: object({
    ...threadWriteFields,
    global: boolean().optional(),
    checkout: checkoutInput.optional(),
    project_only: boolean().optional(),
    project_id: optionalNonEmptyString,
    worktree_id: optionalNonEmptyString,
    tags: array(nonEmptyString).optional(),
    add_tags: array(nonEmptyString).optional(),
    remove_tags: array(nonEmptyString).optional(),
  }),
  send: object({
    key: nonEmptyString,
    ...scopeFields,
    thread_id: optionalNonEmptyString,
    thread_ids: array(nonEmptyString).optional(),
    include_drafts: boolean().optional(),
    instructions: optionalNonEmptyString,
    mode: deliveryModeOption,
    target_session: optionalNonEmptyString,
  }),
  deliver_queued: object({
    key: nonEmptyString,
    ...scopeFields,
    target_session: nonEmptyString,
    mode: deliveryModeOption,
    delivery_id: optionalNonEmptyString,
    thread_id: optionalNonEmptyString,
  }),
  cancel: object({
    key: nonEmptyString,
    delivery_id: optionalNonEmptyString,
    thread_id: optionalNonEmptyString,
    generation: optionalNumber,
    queued_only: boolean().optional(),
  }),
  get: object({
    delivery_id: nonEmptyString,
  }),
  ack: object(deliveryGenerationFields),
  finish: object({
    ...deliveryGenerationFields,
    body: nonEmptyString,
    harness: optionalNonEmptyString,
  }),
};

export type ToolInput<Key extends keyof typeof inputs> = Infer<
  (typeof inputs)[Key]
>;
export type CheckoutInput = Infer<typeof checkoutInput>;
export type CaptureInput = Infer<typeof captureInput>;

type JsonSchemaNode = Record<string, unknown>;

const jsonNonEmptyString: JsonSchemaNode = { type: "string", minLength: 1 };
const jsonString: JsonSchemaNode = { type: "string" };
const jsonNullableString: JsonSchemaNode = { type: ["string", "null"] };
const jsonNumber: JsonSchemaNode = { type: "number" };
const jsonNullableNumber: JsonSchemaNode = { type: ["number", "null"] };
const jsonBoolean: JsonSchemaNode = { type: "boolean" };
const jsonNullableObject: JsonSchemaNode = { type: ["object", "null"] };

function jsonEnum(values: readonly string[]): JsonSchemaNode {
  return { type: "string", enum: [...values] };
}

function jsonArray(items: JsonSchemaNode): JsonSchemaNode {
  return { type: "array", items };
}

function jsonNullable(shape: JsonSchemaNode): JsonSchemaNode {
  return { anyOf: [shape, { type: "null" }] };
}

function jsonObject(
  properties: Record<string, JsonSchemaNode>,
  required: readonly string[] = Object.keys(properties),
): JsonSchemaNode {
  return {
    type: "object",
    properties,
    required: [...required],
    additionalProperties: false,
  };
}

const authorKindSchema = jsonEnum(["human", "agent"]);
const deliveryModeSchema = jsonEnum(["queue", "steer"]);
const threadStatusSchema = jsonEnum(["draft", "open", "resolved"]);
const activeDeliveryStateSchema = jsonEnum(["queued", "sent", "working"]);
const deliveryStateSchema = jsonEnum([
  "queued",
  "sent",
  "working",
  "completed",
  "canceled",
]);
const dispatchDeliveryStateSchema = jsonEnum(["queued", "sent"]);
const captureKindSchema = jsonEnum(["file", "diff", "text", "quote"]);
const captureEncodingSchema = jsonEnum(["text", "base64"]);

const projectShape = jsonObject({
  id: jsonNonEmptyString,
  repo_key: jsonNonEmptyString,
  name: jsonNonEmptyString,
  created_at: jsonNumber,
});

const worktreeShape = jsonObject({
  id: jsonNonEmptyString,
  project_id: jsonNonEmptyString,
  worktree_key: jsonNonEmptyString,
  name: jsonNonEmptyString,
  created_at: jsonNumber,
});

const activeDeliveryShape = jsonObject({
  id: jsonNonEmptyString,
  state: activeDeliveryStateSchema,
  generation: jsonNumber,
  mode: deliveryModeSchema,
  target_session: jsonNullableString,
});

const threadSummaryShape = jsonObject({
  id: jsonNonEmptyString,
  project_id: jsonNullableString,
  worktree_id: jsonNullableString,
  title: jsonNonEmptyString,
  status: threadStatusSchema,
  author_kind: authorKindSchema,
  author_label: jsonNullableString,
  seen_seq: jsonNumber,
  last_seq: jsonNumber,
  content_seq: jsonNumber,
  origin_thread_id: jsonNullableString,
  created_at: jsonNumber,
  tags: jsonArray(jsonNonEmptyString),
  unread: jsonBoolean,
  unsent: jsonBoolean,
  delivery: jsonNullable(activeDeliveryShape),
});

const messageShape = jsonObject({
  id: jsonNonEmptyString,
  thread_id: jsonNonEmptyString,
  seq: jsonNumber,
  author_kind: authorKindSchema,
  author_label: jsonNullableString,
  body: jsonNonEmptyString,
  reply_to_id: jsonNullableString,
  delivery_id: jsonNullableString,
  created_at: jsonNumber,
  edited_at: jsonNullableNumber,
});

const captureShape = jsonObject({
  id: jsonNonEmptyString,
  thread_id: jsonNonEmptyString,
  kind: captureKindSchema,
  label: jsonNonEmptyString,
  media_type: jsonNonEmptyString,
  digest: jsonNonEmptyString,
  encoding: captureEncodingSchema,
  data: jsonString,
  path: jsonNullableString,
  first_line: jsonNullableNumber,
  start_offset: jsonNullableNumber,
  end_offset: jsonNullableNumber,
  provenance: jsonNullableObject,
  seq: jsonNumber,
  created_at: jsonNumber,
});

const prefetchedThreadShape = jsonObject({
  summary: threadSummaryShape,
  messages: jsonArray(messageShape),
  captures: jsonArray(captureShape),
});

const latestMessagePreviewShape = jsonObject({
  author_kind: authorKindSchema,
  author_label: jsonNullableString,
  body: jsonNonEmptyString,
});

const locationItemShape = jsonObject({
  thread_id: jsonNonEmptyString,
  title: jsonNonEmptyString,
  status: threadStatusSchema,
  unread: jsonBoolean,
  unsent: jsonBoolean,
  created_at: jsonNumber,
  latest_message: jsonNullable(latestMessagePreviewShape),
  capture: captureShape,
});

const changeRecordShape = jsonObject({
  seq: jsonNumber,
  project_id: jsonNullableString,
  worktree_id: jsonNullableString,
  thread_id: jsonNullableString,
  kind: jsonNonEmptyString,
  record_id: jsonNonEmptyString,
  at: jsonNumber,
});

const createdThreadFields: Record<string, JsonSchemaNode> = {
  thread: threadSummaryShape,
  message_id: jsonNullableString,
  capture_ids: jsonArray(jsonNonEmptyString),
  project_id: jsonNullableString,
  worktree_id: jsonNullableString,
};

const batchCreatedThreadItemShape = jsonObject({
  item_key: jsonNonEmptyString,
  ...createdThreadFields,
});

const deliveryDispatchItemShape = jsonObject({
  thread_id: jsonNonEmptyString,
  delivery_id: jsonNonEmptyString,
  generation: jsonNumber,
  state: dispatchDeliveryStateSchema,
  mode: deliveryModeSchema,
  target_session: jsonNullableString,
});

const deliveryRecordShape = jsonObject({
  id: jsonNonEmptyString,
  thread_id: jsonNonEmptyString,
  trigger_message_id: jsonNullableString,
  instructions: jsonNonEmptyString,
  mode: deliveryModeSchema,
  state: deliveryStateSchema,
  generation: jsonNumber,
  target_session: jsonNullableString,
  result_message_id: jsonNullableString,
  created_seq: jsonNumber,
  updated_seq: jsonNumber,
  snapshot_seq: jsonNumber,
});

const outputs = {
  sync: jsonSchema(
    jsonObject(
      {
        unchanged: jsonBoolean,
        cursor: jsonNumber,
        project: jsonNullable(projectShape),
        worktree: jsonNullable(worktreeShape),
        projects: jsonArray(projectShape),
        worktrees: jsonArray(worktreeShape),
        tags: jsonArray(jsonNonEmptyString),
        threads: jsonArray(threadSummaryShape),
        next: jsonNullableString,
        changed_paths: jsonArray(jsonNonEmptyString),
        thread: prefetchedThreadShape,
      },
      ["unchanged", "cursor"],
    ),
  ),
  thread: jsonSchema(
    jsonObject({
      thread: threadSummaryShape,
      messages: jsonArray(messageShape),
      captures: jsonArray(captureShape),
      snapshot: jsonNumber,
    }),
  ),
  locations: jsonSchema(
    jsonObject({
      items: jsonArray(locationItemShape),
      cursor: jsonNumber,
      has_more: jsonBoolean,
      snapshot: jsonNumber,
    }),
  ),
  changes: jsonSchema(
    jsonObject({
      items: jsonArray(changeRecordShape),
      cursor: jsonNumber,
      has_more: jsonBoolean,
    }),
  ),
  create: jsonSchema(
    jsonObject(
      {
        ...createdThreadFields,
        items: jsonArray(batchCreatedThreadItemShape),
        cursor: jsonNumber,
      },
      ["cursor"],
    ),
  ),
  edit_draft: jsonSchema(
    jsonObject({
      thread: threadSummaryShape,
      message_id: jsonNonEmptyString,
      cursor: jsonNumber,
    }),
  ),
  discard_draft: jsonSchema(
    jsonObject({
      thread_id: jsonNonEmptyString,
      cursor: jsonNumber,
    }),
  ),
  reply: jsonSchema(
    jsonObject({
      message: messageShape,
      capture_ids: jsonArray(jsonNonEmptyString),
      thread: threadSummaryShape,
      cursor: jsonNumber,
    }),
  ),
  read_state: jsonSchema(
    jsonObject({
      thread: threadSummaryShape,
      cursor: jsonNumber,
    }),
  ),
  resolve: jsonSchema(
    jsonObject({
      thread: threadSummaryShape,
      cursor: jsonNumber,
    }),
  ),
  organize: jsonSchema(
    jsonObject({
      thread: threadSummaryShape,
      cursor: jsonNumber,
    }),
  ),
  send: jsonSchema(
    jsonObject({
      items: jsonArray(deliveryDispatchItemShape),
      skipped_thread_ids: jsonArray(jsonNonEmptyString),
      cursor: jsonNumber,
    }),
  ),
  deliver_queued: jsonSchema(
    jsonObject({
      items: jsonArray(deliveryDispatchItemShape),
      cursor: jsonNumber,
    }),
  ),
  cancel: jsonSchema(
    jsonObject({
      delivery_id: jsonNonEmptyString,
      thread_id: jsonNonEmptyString,
      cursor: jsonNumber,
    }),
  ),
  get: jsonSchema(
    jsonObject({
      delivery: deliveryRecordShape,
      thread: threadSummaryShape,
      messages: jsonArray(messageShape),
      captures: jsonArray(captureShape),
    }),
  ),
  ack: jsonSchema(
    jsonObject({
      delivery_id: jsonNonEmptyString,
      thread_id: jsonNonEmptyString,
      generation: jsonNumber,
      state: jsonEnum(["working"]),
      delivery: deliveryRecordShape,
      thread: threadSummaryShape,
      messages: jsonArray(messageShape),
      captures: jsonArray(captureShape),
      cursor: jsonNumber,
    }),
  ),
  finish: jsonSchema(
    jsonObject({
      delivery_id: jsonNonEmptyString,
      thread_id: jsonNonEmptyString,
      generation: jsonNumber,
      state: jsonEnum(["completed"]),
      message: messageShape,
      cursor: jsonNumber,
    }),
  ),
};

function defineQuery<Input, Output>(
  input: Schema<Input>,
  output: Schema<Output>,
  description: string,
  handler: (sql: AppQueryContext["sql"], input: Input) => unknown,
) {
  return query(
    { description, input, output },
    async (context: AppQueryContext, args) =>
      output.parse(handler(context.sql, args)),
  );
}

function defineMutation<Input, Output>(
  input: Schema<Input>,
  output: Schema<Output>,
  description: string,
  handler: (sql: AppMutationContext["sql"], input: Input) => Promise<unknown>,
) {
  return mutation(
    { description, input, output },
    async (context: AppMutationContext, args) =>
      output.parse(await handler(context.sql, args)),
  );
}

export const inbox = router(
  {
    sync: defineQuery(
      inputs.sync,
      outputs.sync,
      "Sync worktree, project, global, or all threads.",
      inboxStore.inboxSync,
    ),
    thread: defineQuery(
      inputs.thread,
      outputs.thread,
      "Read one thread, messages, and captures.",
      inboxStore.inboxThread,
    ),
    locations: defineQuery(
      inputs.locations,
      outputs.locations,
      "Read file-backed captures in scope.",
      inboxStore.inboxLocations,
    ),
    changes: defineQuery(
      inputs.changes,
      outputs.changes,
      "Page committed changes after cursor.",
      inboxStore.inboxChanges,
    ),
  },
  {
    title: "Inbox",
    description: "Read worktree, project, and cross-project inbox state.",
  },
);

export const threads = router(
  {
    create: defineMutation(
      inputs.create,
      outputs.create,
      "Create one or up to 25 threads.",
      threadsStore.threadsCreate,
    ),
    edit_draft: defineMutation(
      inputs.edit_draft,
      outputs.edit_draft,
      "Update title and opening message of a draft.",
      threadsStore.threadsEditDraft,
    ),
    discard_draft: defineMutation(
      inputs.discard_draft,
      outputs.discard_draft,
      "Discard a draft thread.",
      threadsStore.threadsDiscardDraft,
    ),
    reply: defineMutation(
      inputs.reply,
      outputs.reply,
      "Append a message and optional captures.",
      threadsStore.threadsReply,
    ),
    read_state: defineMutation(
      inputs.read_state,
      outputs.read_state,
      "Advance seen_seq or toggle unread.",
      threadsStore.threadsReadState,
    ),
    resolve: defineMutation(
      inputs.resolve,
      outputs.resolve,
      "Resolve or reopen a thread.",
      threadsStore.threadsResolve,
    ),
    organize: defineMutation(
      inputs.organize,
      outputs.organize,
      "Move a thread between scopes and/or update its tags.",
      threadsStore.threadsOrganize,
    ),
  },
  {
    title: "Threads",
    description:
      "Create, draft, reply to, read-mark, resolve, and organize threads.",
  },
);

export const deliveries = router(
  {
    send: defineMutation(
      inputs.send,
      outputs.send,
      "Queue or send deliveries.",
      deliveriesStore.deliveriesSend,
    ),
    deliver_queued: defineMutation(
      inputs.deliver_queued,
      outputs.deliver_queued,
      "Mark queued deliveries sent.",
      deliveriesStore.deliveriesDeliverQueued,
    ),
    cancel: defineMutation(
      inputs.cancel,
      outputs.cancel,
      "Cancel an open delivery.",
      deliveriesStore.deliveriesCancel,
    ),
    get: defineQuery(
      inputs.get,
      outputs.get,
      "Fetch delivery with pinned messages and captures.",
      deliveriesStore.deliveriesGet,
    ),
    ack: defineMutation(
      inputs.ack,
      outputs.ack,
      "Acknowledge an active delivery generation and return pinned messages and captures.",
      deliveriesStore.deliveriesAck,
    ),
    finish: defineMutation(
      inputs.finish,
      outputs.finish,
      "Save agent answer and complete delivery.",
      deliveriesStore.deliveriesFinish,
    ),
  },
  {
    title: "Deliveries",
    description: "Queue, send, cancel, pick up, ack, and complete deliveries.",
  },
);
