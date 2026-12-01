import {
  array,
  boolean,
  defineProvider,
  jsonSchema,
  mutation,
  number,
  object,
  query,
  record,
  router,
  secrets,
  string,
  type Fields,
  type Schema,
  type MutationContext,
  type QueryContext,
} from "apps";
import * as store from "./v2-store.js";

const text = string({ minLength: 1 });
const optionalText = text.optional();
const optionalNumber = number().optional();
const nullableText = jsonSchema({ type: ["string", "null"] });
const nullableNumber = jsonSchema({ type: ["number", "null"] });
const choice = (...values: string[]) =>
  jsonSchema({ type: "string", enum: values }) as Schema<string>;

const identity = defineProvider({
  name: "Commentry workspace membership",
  auth: {
    executor: secrets({
      label: "Use Executor account",
      fields: object({}),
    }),
  },
});

export const requirements = {
  user: { accounts: { commentryIdentity: identity.many() } },
};
type Query = QueryContext<typeof requirements>;
type Mutation = MutationContext<typeof requirements>;

async function identities(ctx: Query | Mutation) {
  const accounts = ctx.user?.accounts.commentryIdentity ?? [];
  const ids = new Set(accounts.map(({ id }) => id));
  return Promise.all(
    Array.from(ids, (id) => store.digest(`executor-account:${id}`)),
  );
}

const access = { workspace: text, identity: optionalText };
const writeFields = { ...access, key: text };
type Access = { workspace: string; identity?: string };
type Write = Access & { key: string };

function readTool<I extends Access, O>(
  description: string,
  input: Schema<I>,
  output: Schema<O>,
  run: (ctx: store.Scope, input: I) => unknown,
) {
  return query({ description, input, output }, async (ctx: Query, args) =>
    output.parse(
      run(
        store.scope(
          ctx.sql,
          args.workspace,
          await identities(ctx),
          args.identity,
        ),
        args,
      ),
    ),
  );
}

type WriteOptions<O> = {
  allowReader?: boolean;
  emptyClaim?: (result: O) => boolean;
};

async function write<I extends Write, O>(
  ctx: Mutation,
  name: string,
  args: I,
  output: Schema<O>,
  run: (scope: store.Scope, input: I) => unknown,
  options?: WriteOptions<O>,
) {
  return store.write(
    ctx.sql,
    await identities(ctx),
    name,
    args,
    (scope, command) => {
      store.requireThat(
        options?.allowReader || scope.role !== "reader",
        "workspace write role required",
      );
      return output.parse(run(scope, command));
    },
    options?.emptyClaim,
  );
}

function writeTool<I extends Write, O>(
  name: string,
  description: string,
  input: Schema<I>,
  output: Schema<O>,
  run: (ctx: store.Scope, input: I) => unknown,
  options?: WriteOptions<O>,
) {
  return mutation({ description, input, output }, (ctx: Mutation, args) =>
    write(ctx, name, args, output, run, options),
  );
}

const readInput = <F extends Fields>(fields: F) =>
  object({ ...access, ...fields });
const writeInput = <F extends Fields>(fields: F) =>
  object({ ...writeFields, ...fields });
const page = { after: optionalNumber, limit: optionalNumber };
const itemPage = { after_id: optionalText, limit: optionalNumber };
const ref = object({ id: text, cursor: number() });
const savedThread = object({
  id: text,
  cursor: number(),
  project_id: optionalText,
  worktree_id: optionalText,
});
const cursor = object({ cursor: number() });
const thread = object({
  id: text,
  title: text,
  project_id: nullableText,
  worktree_id: nullableText,
  actor_id: text,
  agent: nullableText,
  resolved: boolean(),
  last_change: number(),
  content_change: optionalNumber,
  unread: boolean(),
  pending: boolean(),
  unsent: boolean(),
  delivery: nullableText,
  delivery_attempt_id: nullableText,
  delivery_expires_in_ms: nullableNumber,
});
const threadPage = object({
  items: array(thread),
  next: nullableText,
  snapshot: number(),
});
const viewer = object({ actor_id: text, role: text });
const messageFields = {
  body: string(),
  reply_to: optionalText,
  anchors: array(text).optional(),
};
const message = object({
  id: text,
  thread_id: text,
  actor_id: text,
  reply_to: nullableText,
  position: number(),
  revision_id: text,
  revision_cursor: number(),
  body: string(),
  at: number(),
  agent: nullableText,
  anchors: array(text),
});
const messageRef = object({ id: text, revision_id: text, cursor: number() });
const messagePage = object({
  items: array(message),
  cursor: number(),
  has_more: boolean(),
  snapshot: number(),
});
const anchorFields = {
  revision_id: optionalText,
  version_id: optionalText,
  start: optionalNumber,
  end: optionalNumber,
};
const anchor = object({
  id: text,
  revision_id: nullableText,
  version_id: nullableText,
  start: nullableNumber,
  end: nullableNumber,
});
const recordFields = { id: text, name: text };
const member = object({
  ...recordFields,
  kind: text,
  role: text,
  active: number(),
});
const memberPage = object({ items: array(member), next: nullableText });
const session = object({
  id: text,
  actor_id: text,
  runtime: text,
  host: text,
  external_id: text,
});
const link = object({ related_id: text, kind: text, anchor_id: nullableText });
const recoveryGrant = object({
  workspace: text,
  actor_id: text,
  previous_fingerprint: text,
  replacement_fingerprint: text,
});
const capture = object({
  origin: optionalText,
  filetype: optionalText,
  modified: boolean().optional(),
  git: record(string()).optional(),
}).optional();
const provenance = {
  repository_id: optionalText,
  path: optionalText,
  revision: optionalText,
  base_revision: optionalText,
  side: choice("old", "new").optional(),
  first_line: optionalNumber,
};
const artifactInput = {
  artifact_id: optionalText,
  name: optionalText,
  media_type: text,
  encoding: choice("text", "base64"),
  data: string(),
  ...provenance,
  capture,
};
const artifactSaved = object({ id: text, artifact_id: text, cursor: number() });

const artifactMetadata = {
  id: text,
  cursor: number(),
  media_type: text,
  repository_id: nullableText,
  path: nullableText,
  revision: nullableText,
  base_revision: nullableText,
  side: nullableText,
  first_line: nullableNumber,
};
const artifact = object({
  ...artifactMetadata,
  artifact_id: text,
  name: text,
  encoding: text,
  data: string(),
  capture,
});
const evidenceFields = {
  anchor,
  version: artifact.optional(),
  message: message.optional(),
};
const threadAnchor = object({ anchor_id: text, seq: number() });
const comparison = object({
  id: text,
  label: text,
  before_id: text,
  after_id: text,
  seq: number(),
});
const inboxEvidence = object({
  anchors: array(threadAnchor),
  comparisons: array(comparison),
  evidence: array(object(evidenceFields)),
  cursor: number(),
  has_more: boolean(),
  snapshot: number(),
});
const inboxHistoryFields = {
  order: choice("recent", "oldest"),
  include_members: boolean().optional(),
  include_evidence: boolean().optional(),
};
const inboxDetails = {
  members: memberPage.optional(),
  detail: inboxEvidence.optional(),
};
const requestFields = {
  id: text,
  thread_id: text,
  actor_id: text,
  instructions: text,
  trigger_revision_id: nullableText,
  recipient_actor_id: nullableText,
  recipient_session_id: nullableText,
  mode: text,
  state: text,
  context_cursor: number(),
  created_seq: number(),
  route_seq: number(),
  result_message_id: nullableText,
};
const attemptShape = {
  type: "object",
  required: [
    "id",
    "request_id",
    "actor_id",
    "session_id",
    "generation",
    "expires_at",
    "received_at",
    "status",
  ],
  properties: {
    id: { type: "string" },
    request_id: { type: "string" },
    actor_id: { type: "string" },
    session_id: { type: ["string", "null"] },
    generation: { type: "integer" },
    expires_at: { type: "integer" },
    received_at: { type: ["integer", "null"] },
    status: { enum: ["active", "released", "expired", "finished", "canceled"] },
  },
  additionalProperties: false,
};
const attempt = jsonSchema({ anyOf: [{ type: "null" }, attemptShape] });
const checkoutFields = { repository_key: text, worktree_key: text };
const runtimeTargetKey = { project_id: text, checkout_key: text };
const runtimeTarget = object({
  id: text,
  harness: text,
  name: optionalText,
  rex_session: text,
  rex_block: text,
});
const agentFields = { agent_runtime: optionalText };
const threadFields = {
  title: text,
  project_id: optionalText,
  checkout: object({ ...checkoutFields, name: text }).optional(),
  origin: object({ thread_id: text, anchor_id: optionalText }).optional(),
  message: object(messageFields).optional(),
  anchors: array(text).optional(),
  collection_ids: array(text).optional(),
};
const draftFields = { thread_id: text, expected_revision: text };
const recipient = {
  recipient_actor_id: optionalText,
  recipient_session_id: optionalText,
  mode: choice("queue", "steer").optional(),
};

function catalog(table: "projects" | "repositories" | "collections") {
  return router({
    create: writeTool(
      `${table}.create`,
      "Create a named workspace record.",
      writeInput({
        name: text,
        ...(table === "repositories" ? { url: optionalText } : {}),
      }),
      ref,
      (ctx, input) => store.catalogCreate(ctx, table, input),
    ),
    list: readTool(
      "List named workspace records by ID.",
      readInput(itemPage),
      object({
        items: array(
          object({
            ...recordFields,
            ...(table === "repositories" ? { url: nullableText } : {}),
          }),
        ),
        next: nullableText,
      }),
      (ctx, input) => store.catalogList(ctx, table, input),
    ),
  });
}

export const v2 = router<Query, Mutation>({
  identities: query(
    {
      description:
        "List shareable fingerprints of your linked Commentry identities.",
      input: object({}),
      output: object({ fingerprints: array(text) }),
    },
    async (ctx: Query) => ({ fingerprints: await identities(ctx) }),
  ),
  workspaces: router({
    create: mutation(
      {
        description:
          "Create a private workspace owned by the selected linked Commentry identity.",
        input: object({
          identity: optionalText,
          key: text,
          name: text,
          actor_name: text,
        }),
        output: object({ workspace: text, actor_id: text }),
      },
      async (ctx: Mutation, args) =>
        store.bootstrap(ctx.sql, await identities(ctx), args),
    ),
    list: query(
      {
        description:
          "Page through workspaces and memberships available to your linked identities.",
        input: object(itemPage),
        output: object({
          items: array(
            object({
              workspace: text,
              name: text,
              actor_id: text,
              role: text,
              identity: text,
            }),
          ),
          next: nullableText,
        }),
      },
      async (ctx: Query, input) => {
        const candidates = await identities(ctx);
        const size = input.limit ?? 20;
        store.requireThat(
          Number.isSafeInteger(size) && size >= 1 && size <= 100,
          "invalid limit",
        );
        const rows = ctx.sql
          .exec<{
            workspace: string;
            name: string;
            actor_id: string;
            role: string;
            identity: string;
            key: string;
          }>(
            `SELECT w.id AS workspace,w.name,m.id AS actor_id,m.role,m.fingerprint AS identity,w.id||':'||m.id AS key
         FROM v2_members m JOIN v2_workspaces w ON w.id=m.workspace_id
         WHERE m.active=1 AND m.fingerprint IN (SELECT value FROM json_each(?)) AND w.id||':'||m.id>?
         ORDER BY w.id,m.id LIMIT ?`,
            JSON.stringify(candidates),
            input.after_id ?? "",
            size + 1,
          )
          .toArray();
        return {
          items: rows.slice(0, size).map(({ key: _, ...row }) => row),
          next: rows.length > size ? rows[size - 1]!.key : null,
        };
      },
    ),
  }),
  members: router({
    me: readTool(
      "Identify the selected workspace actor and their role.",
      readInput({}),
      viewer,
      (ctx) => ({ actor_id: ctx.actor, role: ctx.role }),
    ),
    recover: mutation(
      {
        description:
          "Restore an active workspace membership using a recovery grant bundled by the Executor app operator.",
        input: object({ workspace: text, actor_id: text }),
        output: ref,
      },
      async (ctx: Mutation, input) => {
        const file = ctx.files.find(
          ({ path }) => path === "membership-recovery.json",
        );
        store.requireThat(file, "membership recovery is not authorized");
        const grant = recoveryGrant.parse(JSON.parse(file.content));
        store.requireThat(
          grant.workspace === input.workspace &&
            grant.actor_id === input.actor_id,
          "membership recovery is not authorized",
        );
        return store.recoverMembership(ctx.sql, grant, await identities(ctx));
      },
    ),
    add: writeTool(
      "members.add",
      "Grant access to an actor by their public Commentry identity fingerprint.",
      writeInput({
        fingerprint: text,
        name: text,
        kind: choice("person", "agent", "service"),
        role: choice("owner", "member", "reader"),
      }),
      ref,
      store.memberAdd,
    ),
    remove: writeTool(
      "members.remove",
      "Revoke workspace access while preserving authorship.",
      writeInput({ actor_id: text }),
      cursor,
      (ctx, input) => store.memberRemove(ctx, input.actor_id),
    ),
    list: readTool(
      "Page workspace actors and their roles.",
      readInput(itemPage),
      memberPage,
      store.memberList,
    ),
  }),
  projects: catalog("projects"),
  repositories: catalog("repositories"),
  collections: catalog("collections"),
  checkouts: router({
    lookup: readTool(
      "Resolve a Git repository and worktree without creating either record.",
      readInput(checkoutFields),
      object({ project_id: nullableText, worktree_id: nullableText }),
      store.checkoutLookup,
    ),
  }),
  runtime_targets: router({
    get: readTool(
      "Read the caller's selected runtime for one checkout.",
      readInput(runtimeTargetKey),
      object({ target: runtimeTarget.optional() }),
      store.runtimeTarget,
    ),
    replace: writeTool(
      "runtime_targets.replace",
      "Compare and replace or detach the selected local runtime without changing any requests.",
      writeInput({
        ...runtimeTargetKey,
        expected: optionalText,
        target: runtimeTarget.optional(),
      }),
      cursor,
      store.replaceRuntimeTarget,
    ),
  }),
  inbox: router({
    open: readTool(
      "Read the first project catalog page and viewer, optionally with a snapshot-pinned conversation. Reuse snapshot as after to skip a quiet refresh; omit after when a lease deadline requires rechecking.",
      readInput({
        project_id: text,
        worktree_id: optionalText,
        ...page,
        paths_after: optionalNumber,
        thread_id: optionalText,
        fallback: object({
          order: choice("catalog", "recent"),
          within: array(text).optional(),
          open_only: boolean().optional(),
          preferred_id: optionalText,
          pinned_id: optionalText,
        }).optional(),
        history: object({
          ...inboxHistoryFields,
          known_versions: record(number()).optional(),
          known_content_versions: record(number()).optional(),
        }).optional(),
      }),
      object({
        unchanged: boolean().optional(),
        cursor: optionalNumber,
        changed_paths: array(text).optional(),
        catalog: threadPage.optional(),
        viewer: viewer.optional(),
        thread: thread.optional(),
        history: messagePage.optional(),
        ...inboxDetails,
      }),
      store.inboxOpen,
    ),
    conversation: readTool(
      "Read the first history page and optional details for a known project thread without reloading the catalog. Supply the displayed last_change to pin the snapshot.",
      readInput({
        project_id: text,
        thread_id: text,
        snapshot: optionalNumber,
        history: object(inboxHistoryFields),
      }),
      object({ history: messagePage, viewer, ...inboxDetails }),
      store.inboxConversation,
    ),
    evidence: readTool(
      "Page a conversation's attached anchors and comparisons with their immutable evidence. Reuse snapshot and cursor to continue.",
      readInput({
        thread_id: text,
        snapshot: optionalNumber,
        after: optionalNumber,
      }),
      inboxEvidence,
      store.inboxEvidence,
    ),
  }),
  threads: router({
    capture: mutation(
      {
        description:
          "Atomically save a conversation, its captured artifacts and immutable anchors; pass artifact bytes as input data.",
        input: writeInput({
          ...threadFields,
          ...agentFields,
          pending: boolean().optional(),
          evidence: array(
            object({
              artifact: object(artifactInput),
              start: optionalNumber,
              end: optionalNumber,
            }),
          ),
        }),
        output: savedThread,
      },
      async (ctx: Mutation, args) => {
        store.requireThat(
          args.evidence.length <= 16,
          "expected at most 16 captures",
        );
        const hashes = await Promise.all(
          args.evidence.map(({ artifact }) => {
            store.requireThat(
              artifact.data.length <= 262144,
              "artifact content is too large",
            );
            return store.digest(
              JSON.stringify([artifact.encoding, artifact.data]),
            );
          }),
        );
        return write(
          ctx,
          "threads.capture",
          args,
          savedThread,
          (scope, input) => {
            const anchors = input.evidence.map(
              ({ artifact, start, end }, at) => {
                const version = store.artifactVersion(
                  scope,
                  artifact,
                  hashes[at]!,
                );
                return store.anchorCreate(scope, {
                  version_id: version.id,
                  start,
                  end,
                }).id;
              },
            );
            return store.threadCreate(scope, {
              ...input,
              anchors: [...(input.anchors ?? []), ...anchors],
            });
          },
        );
      },
    ),
    create: writeTool(
      "threads.create",
      "Create a standalone or extracted thread with optional first message and evidence. Agent callers supply agent_runtime. Pending saves an editable draft until its first agent request.",
      writeInput({
        ...threadFields,
        ...agentFields,
        pending: boolean().optional(),
      }),
      savedThread,
      store.threadCreate,
    ),
    edit_draft: writeTool(
      "threads.edit_draft",
      "Revise the author's unsent draft without changing its capture. Check the displayed revision first.",
      writeInput({ ...draftFields, title: text, body: string() }),
      messageRef,
      store.editDraft,
    ),
    discard_draft: writeTool(
      "threads.discard_draft",
      "Remove the author's unsent draft from the inbox without rewriting its capture or history.",
      writeInput(draftFields),
      cursor,
      store.discardDraft,
    ),
    publish: writeTool(
      "threads.publish",
      "Create 1 to 25 threads in one transaction. Agent callers supply agent_runtime for the batch.",
      writeInput({
        ...agentFields,
        items: array(object({ item_key: text, ...threadFields })),
      }),
      object({
        items: array(object({ item_key: text, id: text, cursor: number() })),
        cursor: number(),
      }),
      store.publish,
    ),
    get: readTool(
      "Read a thread summary and the current workspace snapshot cursor.",
      readInput({ thread_id: text }),
      object({ thread, snapshot: number() }),
      (ctx, input) => store.threadGet(ctx, input.thread_id),
    ),
    list: readTool(
      "Page thread summaries by stable ID, optionally within a project or collection.",
      readInput({
        ...itemPage,
        project_id: optionalText,
        worktree_id: optionalText,
        collection_id: optionalText,
      }),
      threadPage,
      store.threadList,
    ),
    resolve: writeTool(
      "threads.resolve",
      "Change thread resolution independently of work requests.",
      writeInput({ thread_id: text, resolved: boolean() }),
      cursor,
      store.resolveThread,
    ),
    link: writeTool(
      "threads.link",
      "Link discussions within a workspace, optionally naming an exact anchor.",
      writeInput({
        thread_id: text,
        related_id: text,
        anchor_id: optionalText,
        kind: choice("derived_from", "related"),
      }),
      cursor,
      store.linkThread,
    ),
    links: readTool(
      "Page outgoing or incoming discussion links.",
      readInput({
        thread_id: text,
        ...itemPage,
        incoming: boolean().optional(),
      }),
      object({ items: array(link), next: nullableText }),
      store.threadLinks,
    ),
    collect: writeTool(
      "threads.collect",
      "Add or remove a thread from a collection.",
      writeInput({ thread_id: text, collection_id: text, present: boolean() }),
      cursor,
      store.collect,
    ),
    attach: writeTool(
      "threads.attach",
      "Attach an immutable anchor to the discussion.",
      writeInput({ thread_id: text, anchor_id: text }),
      cursor,
      store.attachThread,
    ),
    anchors: readTool(
      "Page a discussion's attached anchors.",
      readInput({ thread_id: text, ...page }),
      object({
        items: array(threadAnchor),
        cursor: number(),
        has_more: boolean(),
      }),
      store.threadAnchors,
    ),
    locations: readTool(
      "Page file-backed evidence for a project, optionally limited to one relative path.",
      readInput({
        ...page,
        project_id: text,
        worktree_id: optionalText,
        path: optionalText,
      }),
      object({
        items: array(
          object({
            id: text,
            title: text,
            resolved: boolean(),
            pending: boolean(),
            seq: number(),
            created_at: number(),
            latest: object({ author: text, body: string() }).optional(),
            ...evidenceFields,
          }),
        ),
        cursor: number(),
        has_more: boolean(),
      }),
      store.threadLocations,
    ),
    seen: writeTool(
      "threads.seen",
      "Advance your read position through a change actually viewed on this thread.",
      writeInput({ thread_id: text, cursor: number() }),
      cursor,
      store.markSeen,
      { allowReader: true },
    ),
    unread: writeTool(
      "threads.unread",
      "Mark a thread unread for the caller without moving their read cursor or changing resolution.",
      writeInput({ thread_id: text }),
      cursor,
      store.markUnread,
      { allowReader: true },
    ),
  }),
  messages: router({
    post: writeTool(
      "messages.post",
      "Append a message with optional exact reply target and immutable anchors. Agent callers supply agent_runtime.",
      writeInput({ thread_id: text, ...messageFields, ...agentFields }),
      messageRef,
      (ctx, input) =>
        store.post(ctx, input.thread_id, input, input.agent_runtime),
    ),
    revise: writeTool(
      "messages.revise",
      "Append a new message revision if the expected revision is still current.",
      writeInput({
        message_id: text,
        expected_revision: text,
        body: string(),
        anchors: array(text).optional(),
      }),
      messageRef,
      store.edit,
    ),
    revision: readTool(
      "Read a specific historical message revision.",
      readInput({ revision_id: text }),
      message,
      (ctx, input) => store.messageRevision(ctx, input.revision_id),
    ),
    get: readTool(
      "Resolve a stable message ID to its revision at the given snapshot or the current revision.",
      readInput({ message_id: text, snapshot: optionalNumber }),
      message,
      (ctx, input) => store.messageGet(ctx, input.message_id, input.snapshot),
    ),
    list: readTool(
      "Page messages in position order. Reuse the returned snapshot across pages.",
      readInput({ thread_id: text, ...page, snapshot: optionalNumber }),
      messagePage,
      store.messageList,
    ),
    recent: readTool(
      "Read newest messages first. Pass the returned cursor as before and reuse snapshot to page toward older messages.",
      readInput({
        thread_id: text,
        before: optionalNumber,
        limit: optionalNumber,
        snapshot: optionalNumber,
      }),
      messagePage,
      store.recentMessages,
    ),
  }),
  artifacts: router({
    save: mutation(
      {
        description:
          "Store an immutable version of an artifact. An omitted artifact ID creates an artifact. Use text or base64 content.",
        input: writeInput(artifactInput),
        output: artifactSaved,
      },
      async (ctx: Mutation, args) => {
        store.requireThat(
          args.data.length <= 262144,
          "artifact content is too large",
        );
        const hash = await store.digest(
          JSON.stringify([args.encoding, args.data]),
        );
        return write(
          ctx,
          "artifacts.save",
          args,
          artifactSaved,
          (scope, input) => store.artifactVersion(scope, input, hash),
        );
      },
    ),
    version: readTool(
      "Fetch one immutable artifact version and its provenance and bytes.",
      readInput({ version_id: text }),
      artifact,
      (ctx, input) => store.artifactGet(ctx, input.version_id),
    ),
    versions: readTool(
      "Page artifact version metadata without loading content.",
      readInput({ ...page, artifact_id: text }),
      object({
        items: array(object(artifactMetadata)),
        cursor: number(),
        has_more: boolean(),
      }),
      store.artifactVersions,
    ),
  }),
  anchors: router({
    create: writeTool(
      "anchors.create",
      "Point to exactly one message revision or artifact version, with optional Unicode code-point offsets.",
      writeInput(anchorFields),
      ref,
      store.anchorCreate,
    ),
    get: readTool(
      "Read an immutable anchor.",
      readInput({ anchor_id: text }),
      anchor,
      (ctx, input) => store.anchorGet(ctx, input.anchor_id),
    ),
    evidence: readTool(
      "Fetch immutable evidence for up to 16 anchors without changing read state.",
      readInput({ anchor_ids: array(text) }),
      array(object(evidenceFields)),
      (ctx, input) => store.evidence(ctx, input.anchor_ids),
    ),
  }),
  comparisons: router({
    create: writeTool(
      "comparisons.create",
      "Record an ordered before and after pair of immutable anchors for a discussion.",
      writeInput({
        thread_id: text,
        label: text,
        before_id: text,
        after_id: text,
      }),
      ref,
      store.comparisonCreate,
    ),
    list: readTool(
      "Page a thread's comparisons.",
      readInput({ ...page, thread_id: text }),
      object({
        items: array(comparison),
        cursor: number(),
        has_more: boolean(),
      }),
      store.comparisonList,
    ),
  }),
  sessions: router({
    register: writeTool(
      "sessions.register",
      "Record a session belonging to the caller. Re-registering the same runtime, host and external ID keeps its ID.",
      writeInput({ runtime: text, host: text, external_id: text }),
      ref,
      store.registerSession,
    ),
    bind: writeTool(
      "sessions.bind",
      "Add or remove a session's association with a discussion.",
      writeInput({ thread_id: text, session_id: text, present: boolean() }),
      cursor,
      store.bindSession,
    ),
    list: readTool(
      "Page sessions associated with a thread.",
      readInput({ thread_id: text, ...itemPage }),
      object({ items: array(session), next: nullableText }),
      store.bindings,
    ),
  }),
  requests: router({
    send_batch: writeTool(
      "requests.send_batch",
      "Save up to 25 latest comments at once, from an explicit thread selection or by project cursor. Returns item outcomes, not delivery confirmation.",
      writeInput({
        project_id: text,
        worktree_id: optionalText,
        thread_ids: array(text).optional(),
        after_id: optionalText,
        published_only: boolean().optional(),
        ...recipient,
      }),
      object({
        items: array(
          object({
            thread_id: text,
            request_id: nullableText,
            status: choice("saved", "existing", "skipped", "failed"),
            error: optionalText,
            dispatchable: boolean().optional(),
          }),
        ),
        next: nullableText,
        cursor: number(),
      }),
      store.sendBatch,
    ),
    claim_batch: writeTool(
      "requests.claim_batch",
      "Claim up to 25 owned ordinary requests for one project, dispatch mode and local session. Never takes over an active attempt; recover uncertain deliveries explicitly.",
      writeInput({
        project_id: text,
        worktree_id: optionalText,
        request_ids: array(text),
        session_id: text,
        mode: choice("queue", "steer"),
        lease_ms: optionalNumber,
        exact_session: boolean().optional(),
        expected_route: optionalNumber,
      }),
      object({
        items: array(
          object({
            request_id: text,
            thread_id: nullableText,
            attempt_id: nullableText,
          }),
        ),
        cursor: number(),
      }),
      store.claimBatch,
      {
        emptyClaim: (result) =>
          result.items.every((item) => item.attempt_id === null),
      },
    ),
    create: writeTool(
      "requests.create",
      "Create work independently of the discussion, pinning message history and explicit evidence anchors.",
      writeInput({
        thread_id: text,
        instructions: text,
        trigger_revision_id: optionalText,
        ...recipient,
        history: array(
          object({
            thread_id: text,
            after: optionalNumber,
            through: optionalNumber,
          }),
        ).optional(),
        anchors: array(text).optional(),
      }),
      ref,
      store.requestCreate,
    ),
    send: writeTool(
      "requests.send",
      "Send the caller's latest saved comment as a request with the thread's evidence. Repeated sends of the same revision return the existing request.",
      writeInput({ thread_id: text, ...recipient }),
      object({ id: nullableText, cursor: number(), skipped: boolean() }),
      store.sendThread,
    ),
    pending: readTool(
      "List the caller's unclaimed requests for a project. Expired or uncertain deliveries require explicit recovery.",
      readInput({
        ...page,
        project_id: text,
        worktree_id: optionalText,
        thread_id: optionalText,
      }),
      object({
        items: array(object(requestFields)),
        cursor: number(),
        has_more: boolean(),
      }),
      store.pendingRequests,
    ),
    get: readTool(
      "Read a work request, its pinned context, and latest attempt.",
      readInput({ request_id: text }),
      object({
        ...requestFields,
        anchors: array(text),
        history: array(
          object({
            thread_id: text,
            after_position: number(),
            through_position: number(),
          }),
        ),
        attempt,
      }),
      (ctx, input) => store.requestGet(ctx, input.request_id),
    ),
    list: readTool(
      "Page work requests for one thread in creation order.",
      readInput({ ...page, thread_id: text }),
      object({
        items: array(object(requestFields)),
        cursor: number(),
        has_more: boolean(),
      }),
      store.requestList,
    ),
    history: readTool(
      "Page the original message revisions in an explicitly included history thread.",
      readInput({ ...page, request_id: text, thread_id: text }),
      messagePage,
      store.requestHistory,
    ),
    assign: writeTool(
      "requests.assign",
      "Change the recipient and revoke a matched active lease. Use expired_only to retry only an expired attempt. The mode stays the same unless supplied.",
      writeInput({
        request_id: text,
        expected_route: number(),
        expected_attempt: optionalText,
        expired_only: boolean().optional(),
        ...recipient,
      }),
      cursor,
      store.assign,
    ),
    attempts: readTool(
      "Page the request's delivery attempts by generation.",
      readInput({ ...page, request_id: text }),
      object({
        items: array(jsonSchema(attemptShape)),
        cursor: number(),
        has_more: boolean(),
      }),
      store.attemptList,
    ),
    claim: writeTool(
      "requests.claim",
      "Claim eligible work for your identity or session with a renewable lease. Use a new key for each poll.",
      writeInput({
        request_id: optionalText,
        session_id: optionalText,
        lease_ms: optionalNumber,
      }),
      object({ attempt, cursor: number() }),
      store.claim,
      { emptyClaim: (result) => result.attempt === null },
    ),
    acknowledge: writeTool(
      "requests.acknowledge",
      "Record that the active lease holder received the request.",
      writeInput({ attempt_id: text }),
      cursor,
      (ctx, input) => store.recordAttempt(ctx, input, "acknowledged"),
    ),
    renew: writeTool(
      "requests.renew",
      "Extend an active lease held by the caller.",
      writeInput({ attempt_id: text, lease_ms: optionalNumber }),
      cursor,
      (ctx, input) => store.recordAttempt(ctx, input, "renewed"),
    ),
    release: writeTool(
      "requests.release",
      "Release the caller's active attempt so work can be claimed again.",
      writeInput({ attempt_id: text }),
      cursor,
      (ctx, input) => store.recordAttempt(ctx, input, "released"),
    ),
    finish: writeTool(
      "requests.finish",
      "Append a reply and complete exactly the caller's active work attempt atomically.",
      writeInput({ attempt_id: text, ...messageFields }),
      messageRef,
      store.finish,
    ),
    cancel: writeTool(
      "requests.cancel",
      "Cancel an open request as its creator or workspace owner. pending_only refuses to revoke an active attempt.",
      writeInput({ request_id: text, pending_only: boolean().optional() }),
      cursor,
      store.cancel,
    ),
  }),
  changes: readTool(
    "Page committed workspace changes after a cursor. Continue from the returned cursor.",
    readInput(page),
    object({
      items: array(
        object({
          seq: number(),
          actor_id: text,
          kind: text,
          record_id: text,
          thread_id: nullableText,
          request_id: nullableText,
          at: number(),
        }),
      ),
      cursor: number(),
      has_more: boolean(),
    }),
    store.feed,
  ),
});
