import type { Sql, SqlReader } from "apps";
import type { ToolInput } from "./api.js";
import * as captures from "./captures.js";
import * as core from "./core.js";

type ThreadItemInput = NonNullable<ToolInput<"create">["items"]>[number];

function createSingleThread(
  tx: SqlReader,
  item: Omit<ThreadItemInput, "item_key">,
  preparedCaptures: readonly captures.PreparedCapture[],
  agentRuntime: string | null,
) {
  core.requireText(item.title, 512, "title");
  if (item.body !== undefined) {
    core.requireText(item.body, 16384, "message body");
  }

  if (item.draft) {
    core.assertCondition(
      !agentRuntime && item.body !== undefined,
      agentRuntime
        ? "agent threads cannot be created as drafts"
        : "draft thread requires an opening body",
    );
  }

  core.assertCondition(
    Boolean(item.checkout) !== Boolean(item.project_id),
    "specify checkout or project_id, not both",
  );

  let projectId: string;
  let worktreeId: string | null = null;

  if (item.checkout) {
    core.assertCondition(
      !item.worktree_id,
      "specify checkout or worktree_id, not both",
    );
    const provisioned = core.ensureCheckout(tx, item.checkout);
    projectId = provisioned.project_id;
    worktreeId = provisioned.worktree_id;
  } else {
    core.assertCondition(
      core.queryFirst(
        tx,
        "SELECT 1 FROM projects WHERE id=?",
        item.project_id!,
      ),
      "unknown project",
    );
    projectId = item.project_id!;

    if (item.worktree_id) {
      core.assertCondition(
        core.queryFirst(
          tx,
          "SELECT 1 FROM worktrees WHERE id=? AND project_id=?",
          item.worktree_id,
          projectId,
        ),
        "unknown worktree",
      );
      worktreeId = item.worktree_id;
    }
  }

  if (item.origin_thread_id) {
    core.requireThread(tx, item.origin_thread_id);
  }

  const now = Date.now();
  const threadId = core.generateId();
  const authorKind = agentRuntime ? ("agent" as const) : ("human" as const);
  const initialStatus = item.draft ? "draft" : "open";

  tx.exec(
    "INSERT INTO threads(id,project_id,worktree_id,title,status,author_kind,author_label,origin_thread_id,created_at) VALUES (?,?,?,?,?,?,?,?,?)",
    threadId,
    projectId,
    worktreeId,
    item.title,
    initialStatus,
    authorKind,
    agentRuntime,
    item.origin_thread_id ?? null,
    now,
  );

  const threadRef: core.ThreadRef = {
    id: threadId,
    project_id: projectId,
    worktree_id: worktreeId,
  };
  core.appendChange(tx, "thread.created", threadId, threadRef, true, now);

  let messageId: string | null = null;
  if (item.body !== undefined) {
    const openingMessage = core.insertMessage(
      tx,
      threadRef,
      authorKind,
      agentRuntime,
      item.body,
      null,
      null,
      now,
    );
    messageId = openingMessage.id as string;
  }

  const captureIds = captures.insertCaptures(
    tx,
    threadRef,
    preparedCaptures,
    now,
  );

  return {
    thread: core.requireThread(tx, threadId),
    message_id: messageId,
    capture_ids: captureIds,
    project_id: projectId,
    worktree_id: worktreeId,
  };
}

export async function threadsCreate(sql: Sql, input: ToolInput<"create">) {
  const agentRuntime = core.parseAgentRuntime(input.agent_runtime);
  const isBatch = input.items !== undefined;

  core.assertCondition(
    isBatch !== (input.title !== undefined),
    "specify either title or items",
  );

  if (!isBatch) {
    const preparedCaptures = await captures.prepareCaptures(input.captures);
    return core.runIdempotentWrite(sql, "threads.create", input, (tx) => ({
      ...createSingleThread(
        tx,
        { ...input, title: input.title! },
        preparedCaptures,
        agentRuntime,
      ),
      cursor: core.currentChangeSeq(tx),
    }));
  }

  const rawItems = input.items!;
  const uniqueItemKeys = new Set(rawItems.map((item) => item.item_key));
  core.assertCondition(
    rawItems.length >= 1 &&
      rawItems.length <= 25 &&
      uniqueItemKeys.size === rawItems.length,
    "items requires 1 to 25 distinct item_key values",
  );

  const preparedItems = await Promise.all(
    rawItems.map(async (item) => {
      core.requireText(item.item_key, 160, "item_key");
      const preparedCaptures = await captures.prepareCaptures(item.captures);
      return { item, preparedCaptures };
    }),
  );

  return core.runIdempotentWrite(sql, "threads.create", input, (tx) => ({
    items: preparedItems.map(({ item, preparedCaptures }) => {
      const inheritedTarget =
        item.checkout || item.project_id
          ? {}
          : {
              checkout: input.checkout,
              project_id: input.project_id,
              worktree_id: input.worktree_id,
            };

      return {
        item_key: item.item_key,
        ...createSingleThread(
          tx,
          { ...inheritedTarget, ...item },
          preparedCaptures,
          agentRuntime,
        ),
      };
    }),
    cursor: core.currentChangeSeq(tx),
  }));
}

export async function threadsEditDraft(
  sql: Sql,
  input: ToolInput<"edit_draft">,
) {
  core.requireText(input.title, 512, "title");
  core.requireText(input.body, 16384, "message body");

  return core.runIdempotentWrite(sql, "threads.edit_draft", input, (tx) => {
    const thread = core.requireThread(tx, input.thread_id);
    core.assertCondition(
      thread.status === "draft",
      "only draft threads can be edited",
    );

    const openingMessage = core.queryFirst<{ id: string }>(
      tx,
      "SELECT id FROM messages WHERE thread_id=? ORDER BY seq ASC LIMIT 1",
      thread.id,
    );
    core.assertCondition(openingMessage, "draft thread has no opening message");

    const now = Date.now();
    tx.exec("UPDATE threads SET title=? WHERE id=?", input.title, thread.id);
    tx.exec(
      "UPDATE messages SET body=?,edited_at=? WHERE id=?",
      input.body,
      now,
      openingMessage.id,
    );
    const cursor = core.appendChange(
      tx,
      "thread.edited",
      openingMessage.id,
      thread,
      true,
      now,
    );

    return {
      thread: core.requireThread(tx, thread.id),
      message_id: openingMessage.id,
      cursor,
    };
  });
}

export async function threadsDiscardDraft(
  sql: Sql,
  input: ToolInput<"discard_draft">,
) {
  return core.runIdempotentWrite(sql, "threads.discard_draft", input, (tx) => {
    const thread = core.requireThread(tx, input.thread_id);
    core.assertCondition(
      thread.status === "draft",
      "only draft threads can be discarded",
    );

    tx.exec("UPDATE threads SET status='discarded' WHERE id=?", thread.id);
    const cursor = core.appendChange(tx, "thread.discarded", thread.id, thread);
    return { thread_id: thread.id, cursor };
  });
}

export async function threadsReply(sql: Sql, input: ToolInput<"reply">) {
  core.requireText(input.body, 16384, "message body");
  const agentRuntime = core.parseAgentRuntime(input.agent_runtime);
  const preparedCaptures = await captures.prepareCaptures(input.captures);

  return core.runIdempotentWrite(sql, "threads.reply", input, (tx) => {
    const thread = core.requireThread(tx, input.thread_id);
    core.assertCondition(
      thread.status !== "draft",
      "cannot reply to an unsent draft",
    );

    if (input.reply_to_id) {
      core.assertCondition(
        core.queryFirst(
          tx,
          "SELECT 1 FROM messages WHERE id=? AND thread_id=?",
          input.reply_to_id,
          thread.id,
        ),
        "reply_to_id does not belong to this thread",
      );
    }

    const now = Date.now();
    const message = core.insertMessage(
      tx,
      thread,
      agentRuntime ? "agent" : "human",
      agentRuntime,
      input.body,
      input.reply_to_id ?? null,
      null,
      now,
    );
    const captureIds = captures.insertCaptures(
      tx,
      thread,
      preparedCaptures,
      now,
    );

    return {
      message,
      capture_ids: captureIds,
      thread: core.requireThread(tx, thread.id),
      cursor: core.currentChangeSeq(tx),
    };
  });
}

export async function threadsReadState(
  sql: Sql,
  input: ToolInput<"read_state">,
) {
  core.assertCondition(
    input.seen_seq !== undefined || input.unread !== undefined,
    "specify seen_seq or unread",
  );

  return core.runIdempotentWrite(sql, "threads.read_state", input, (tx) => {
    const thread = core.requireThread(tx, input.thread_id);
    const currentSeq = core.currentChangeSeq(tx);
    let cursor = currentSeq;

    if (input.unread === true) {
      tx.exec("UPDATE threads SET unread_override=1 WHERE id=?", thread.id);
      cursor = core.appendChange(tx, "thread.unread", thread.id, thread);
    } else {
      const requestedSeenSeq =
        input.seen_seq !== undefined
          ? core.requireInteger(input.seen_seq, 0, currentSeq, "seen_seq")
          : thread.last_seq;
      const nextSeenSeq = Math.max(thread.seen_seq, requestedSeenSeq);
      const readStateChanged = nextSeenSeq > thread.seen_seq || thread.unread;

      tx.exec(
        "UPDATE threads SET seen_seq=?,unread_override=0 WHERE id=?",
        nextSeenSeq,
        thread.id,
      );
      if (readStateChanged) {
        cursor = core.appendChange(tx, "thread.seen", thread.id, thread);
      }
    }

    return { thread: core.requireThread(tx, thread.id), cursor };
  });
}

export async function threadsResolve(sql: Sql, input: ToolInput<"resolve">) {
  return core.runIdempotentWrite(sql, "threads.resolve", input, (tx) => {
    const thread = core.requireThread(tx, input.thread_id);
    core.assertCondition(
      thread.status !== "draft",
      "cannot resolve an unsent draft",
    );

    const targetStatus = input.resolved ? "resolved" : "open";
    let cursor = core.currentChangeSeq(tx);

    if (thread.status !== targetStatus) {
      tx.exec(
        "UPDATE threads SET status=? WHERE id=?",
        targetStatus,
        thread.id,
      );
      cursor = core.appendChange(
        tx,
        input.resolved ? "thread.resolved" : "thread.reopened",
        thread.id,
        thread,
      );
    }

    return { thread: core.requireThread(tx, thread.id), cursor };
  });
}
