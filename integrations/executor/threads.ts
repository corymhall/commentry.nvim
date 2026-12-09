import { Clock, Effect } from "effect";
import type { SqlClient } from "effect/sql";
import type { ToolInput } from "./api.ts";
import * as captures from "./captures.ts";
import * as core from "./core.ts";

type ThreadItemInput = NonNullable<ToolInput<"create">["items"]>[number];

type TargetInput = {
  readonly global?: boolean;
  readonly project_only?: boolean;
  readonly checkout?: ThreadItemInput["checkout"];
  readonly project_id?: string;
  readonly worktree_id?: string;
};

function resolveTargetScope(
  sql: SqlClient.SqlClient,
  target: TargetInput,
  defaultGlobal: boolean,
): Effect.Effect<
  { project_id: string | null; worktree_id: string | null } | null,
  core.CommentryError
> {
  return Effect.gen(function* () {
    if (target.project_only) {
      yield* core.ensure(
        Boolean(target.checkout),
        "project_only requires checkout",
      );
    }
    if (target.global === true) {
      yield* core.ensure(
        !target.checkout && !target.project_id && !target.worktree_id,
        "global cannot be combined with checkout, project_id, or worktree_id",
      );
      return { project_id: null, worktree_id: null };
    }

    yield* core.ensure(
      !(target.checkout && target.project_id),
      "specify checkout or project_id, not both",
    );
    if (target.worktree_id) {
      yield* core.ensure(
        Boolean(target.project_id),
        "worktree_id requires project_id",
      );
    }

    if (target.checkout) {
      if (target.project_only) {
        return {
          project_id: yield* core.ensureProject(sql, target.checkout),
          worktree_id: null,
        };
      }
      return yield* core.ensureCheckout(sql, target.checkout);
    }

    if (target.project_id) {
      yield* core.ensure(
        yield* core.queryFirst(
          sql,
          "SELECT 1 FROM projects WHERE id=?",
          target.project_id,
        ),
        "unknown project",
      );
      if (target.worktree_id) {
        yield* core.ensure(
          yield* core.queryFirst(
            sql,
            "SELECT 1 FROM worktrees WHERE id=? AND project_id=?",
            target.worktree_id,
            target.project_id,
          ),
          "unknown worktree",
        );
      }
      return {
        project_id: target.project_id,
        worktree_id: target.worktree_id ?? null,
      };
    }

    yield* core.ensure(
      target.global !== false,
      "global=false requires checkout or project_id",
    );
    return defaultGlobal ? { project_id: null, worktree_id: null } : null;
  });
}

function createSingleThread(
  sql: SqlClient.SqlClient,
  item: Omit<ThreadItemInput, "item_key">,
  preparedCaptures: readonly captures.PreparedCapture[],
  agentRuntime: string | null,
) {
  return Effect.gen(function* () {
    yield* core.requireText(item.title, 512, "title");
    if (item.body !== undefined) {
      yield* core.requireText(item.body, 16384, "message body");
    }

    if (item.draft) {
      yield* core.ensure(
        !agentRuntime && item.body !== undefined,
        agentRuntime
          ? "agent threads cannot be created as drafts"
          : "draft thread requires an opening body",
      );
    }

    const tags = yield* core.parseTags(item.tags);
    const { project_id: projectId, worktree_id: worktreeId } =
      yield* core.ensureDefined(
        yield* resolveTargetScope(sql, item, true),
        "invalid target scope",
      );

    if (item.origin_thread_id) {
      yield* core.requireThread(sql, item.origin_thread_id);
    }

    const now = yield* Clock.currentTimeMillis;
    const threadId = core.generateId();
    const authorKind = agentRuntime ? ("agent" as const) : ("human" as const);
    const initialStatus = item.draft ? "draft" : "open";

    yield* core.execSql(
      sql,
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
    yield* core.appendChange(
      sql,
      "thread.created",
      threadId,
      threadRef,
      true,
      now,
    );
    yield* core.setThreadTags(sql, threadId, tags);

    let messageId: string | null = null;
    if (item.body !== undefined) {
      const openingMessage = yield* core.insertMessage(
        sql,
        threadRef,
        authorKind,
        agentRuntime,
        item.body,
        null,
        null,
        now,
      );
      messageId = openingMessage.id;
    }

    const captureIds = yield* captures.insertCaptures(
      sql,
      threadRef,
      preparedCaptures,
      now,
    );

    return {
      thread: yield* core.requireThread(sql, threadId),
      message_id: messageId,
      capture_ids: captureIds,
      project_id: projectId,
      worktree_id: worktreeId,
    };
  });
}

export function threadsCreate(
  sql: SqlClient.SqlClient,
  input: ToolInput<"create">,
) {
  return Effect.gen(function* () {
    const agentRuntime = yield* core.parseAgentRuntime(input.agent_runtime);
    const isBatch = input.items !== undefined;

    yield* core.ensure(
      isBatch !== (input.title !== undefined),
      "specify either title or items",
    );

    if (!isBatch) {
      const preparedCaptures = yield* captures.prepareCaptures(input.captures);
      return yield* core.runIdempotentWrite(
        sql,
        "threads.create",
        input,
        (tx) =>
          Effect.gen(function* () {
            const created = yield* createSingleThread(
              tx,
              { ...input, title: input.title! },
              preparedCaptures,
              agentRuntime,
            );
            return {
              ...created,
              cursor: yield* core.currentChangeSeq(tx),
            };
          }),
      );
    }

    const rawItems = input.items!;
    const uniqueItemKeys = new Set(rawItems.map((item) => item.item_key));
    yield* core.ensure(
      rawItems.length >= 1 &&
        rawItems.length <= 25 &&
        uniqueItemKeys.size === rawItems.length,
      "items requires 1 to 25 distinct item_key values",
    );

    const preparedItems = yield* Effect.forEach(rawItems, (item) =>
      Effect.gen(function* () {
        yield* core.requireText(item.item_key, 160, "item_key");
        const preparedCaptures = yield* captures.prepareCaptures(item.captures);
        return { item, preparedCaptures };
      }),
    );

    return yield* core.runIdempotentWrite(sql, "threads.create", input, (tx) =>
      Effect.gen(function* () {
        const items = yield* Effect.forEach(
          preparedItems,
          ({ item, preparedCaptures }) =>
            Effect.gen(function* () {
              const hasOwnTarget =
                item.global !== undefined ||
                Boolean(item.checkout || item.project_id || item.worktree_id);
              const inheritedTarget = hasOwnTarget
                ? {}
                : {
                    ...(input.global !== undefined
                      ? { global: input.global }
                      : {}),
                    ...(input.project_only !== undefined
                      ? { project_only: input.project_only }
                      : {}),
                    ...(input.checkout !== undefined
                      ? { checkout: input.checkout }
                      : {}),
                    ...(input.project_id !== undefined
                      ? { project_id: input.project_id }
                      : {}),
                    ...(input.worktree_id !== undefined
                      ? { worktree_id: input.worktree_id }
                      : {}),
                  };
              const inheritedTags =
                item.tags !== undefined || input.tags === undefined
                  ? {}
                  : { tags: input.tags };

              const created = yield* createSingleThread(
                tx,
                { ...inheritedTarget, ...inheritedTags, ...item },
                preparedCaptures,
                agentRuntime,
              );
              return {
                item_key: item.item_key,
                ...created,
              };
            }),
        );
        return {
          items,
          cursor: yield* core.currentChangeSeq(tx),
        };
      }),
    );
  });
}

export function threadsEditDraft(
  sql: SqlClient.SqlClient,
  input: ToolInput<"edit_draft">,
) {
  return Effect.gen(function* () {
    yield* core.requireText(input.title, 512, "title");
    yield* core.requireText(input.body, 16384, "message body");

    return yield* core.runIdempotentWrite(
      sql,
      "threads.edit_draft",
      input,
      (tx) =>
        Effect.gen(function* () {
          const thread = yield* core.requireThread(tx, input.thread_id);
          yield* core.ensure(
            thread.status === "draft",
            "only draft threads can be edited",
          );

          const openingMessage = yield* core.ensureDefined(
            yield* core.queryFirst<{ id: string }>(
              tx,
              "SELECT id FROM messages WHERE thread_id=? ORDER BY seq ASC LIMIT 1",
              thread.id,
            ),
            "draft thread has no opening message",
          );

          const now = yield* Clock.currentTimeMillis;
          yield* core.execSql(
            tx,
            "UPDATE threads SET title=? WHERE id=?",
            input.title,
            thread.id,
          );
          yield* core.execSql(
            tx,
            "UPDATE messages SET body=?,edited_at=? WHERE id=?",
            input.body,
            now,
            openingMessage.id,
          );
          const cursor = yield* core.appendChange(
            tx,
            "thread.edited",
            openingMessage.id,
            thread,
            true,
            now,
          );

          return {
            thread: yield* core.requireThread(tx, thread.id),
            message_id: openingMessage.id,
            cursor,
          };
        }),
    );
  });
}

export function threadsDiscardDraft(
  sql: SqlClient.SqlClient,
  input: ToolInput<"discard_draft">,
) {
  return core.runIdempotentWrite(sql, "threads.discard_draft", input, (tx) =>
    Effect.gen(function* () {
      const thread = yield* core.requireThread(tx, input.thread_id);
      yield* core.ensure(
        thread.status === "draft",
        "only draft threads can be discarded",
      );

      yield* core.execSql(
        tx,
        "UPDATE threads SET status='discarded' WHERE id=?",
        thread.id,
      );
      const cursor = yield* core.appendChange(
        tx,
        "thread.discarded",
        thread.id,
        thread,
      );
      return { thread_id: thread.id, cursor };
    }),
  );
}

export function threadsReply(
  sql: SqlClient.SqlClient,
  input: ToolInput<"reply">,
) {
  return Effect.gen(function* () {
    yield* core.requireText(input.body, 16384, "message body");
    const agentRuntime = yield* core.parseAgentRuntime(input.agent_runtime);
    const preparedCaptures = yield* captures.prepareCaptures(input.captures);

    return yield* core.runIdempotentWrite(sql, "threads.reply", input, (tx) =>
      Effect.gen(function* () {
        const thread = yield* core.requireThread(tx, input.thread_id);
        yield* core.ensure(
          thread.status !== "draft",
          "cannot reply to an unsent draft",
        );

        if (input.reply_to_id) {
          yield* core.ensure(
            yield* core.queryFirst(
              tx,
              "SELECT 1 FROM messages WHERE id=? AND thread_id=?",
              input.reply_to_id,
              thread.id,
            ),
            "reply_to_id does not belong to this thread",
          );
        }

        const now = yield* Clock.currentTimeMillis;
        const message = yield* core.insertMessage(
          tx,
          thread,
          agentRuntime ? "agent" : "human",
          agentRuntime,
          input.body,
          input.reply_to_id ?? null,
          null,
          now,
        );
        const captureIds = yield* captures.insertCaptures(
          tx,
          thread,
          preparedCaptures,
          now,
        );

        return {
          message,
          capture_ids: captureIds,
          thread: yield* core.requireThread(tx, thread.id),
          cursor: yield* core.currentChangeSeq(tx),
        };
      }),
    );
  });
}

export function threadsReadState(
  sql: SqlClient.SqlClient,
  input: ToolInput<"read_state">,
) {
  return Effect.gen(function* () {
    yield* core.ensure(
      input.seen_seq !== undefined || input.unread !== undefined,
      "specify seen_seq or unread",
    );

    return yield* core.runIdempotentWrite(
      sql,
      "threads.read_state",
      input,
      (tx) =>
        Effect.gen(function* () {
          const thread = yield* core.requireThread(tx, input.thread_id);
          const currentSeq = yield* core.currentChangeSeq(tx);
          let cursor = currentSeq;

          if (input.unread === true) {
            yield* core.execSql(
              tx,
              "UPDATE threads SET unread_override=1 WHERE id=?",
              thread.id,
            );
            cursor = yield* core.appendChange(
              tx,
              "thread.unread",
              thread.id,
              thread,
            );
          } else {
            const requestedSeenSeq =
              input.seen_seq !== undefined
                ? yield* core.requireInteger(
                    input.seen_seq,
                    0,
                    currentSeq,
                    "seen_seq",
                  )
                : thread.last_seq;
            const nextSeenSeq = Math.max(thread.seen_seq, requestedSeenSeq);
            const readStateChanged =
              nextSeenSeq > thread.seen_seq || thread.unread;

            yield* core.execSql(
              tx,
              "UPDATE threads SET seen_seq=?,unread_override=0 WHERE id=?",
              nextSeenSeq,
              thread.id,
            );
            if (readStateChanged) {
              cursor = yield* core.appendChange(
                tx,
                "thread.seen",
                thread.id,
                thread,
              );
            }
          }

          return {
            thread: yield* core.requireThread(tx, thread.id),
            cursor,
          };
        }),
    );
  });
}

export function threadsResolve(
  sql: SqlClient.SqlClient,
  input: ToolInput<"resolve">,
) {
  return core.runIdempotentWrite(sql, "threads.resolve", input, (tx) =>
    Effect.gen(function* () {
      const thread = yield* core.requireThread(tx, input.thread_id);
      yield* core.ensure(
        thread.status !== "draft",
        "cannot resolve an unsent draft",
      );

      const targetStatus = input.resolved ? "resolved" : "open";
      let cursor = yield* core.currentChangeSeq(tx);

      if (thread.status !== targetStatus) {
        yield* core.execSql(
          tx,
          "UPDATE threads SET status=? WHERE id=?",
          targetStatus,
          thread.id,
        );
        cursor = yield* core.appendChange(
          tx,
          input.resolved ? "thread.resolved" : "thread.reopened",
          thread.id,
          thread,
        );
      }

      return { thread: yield* core.requireThread(tx, thread.id), cursor };
    }),
  );
}

export function threadsOrganize(
  sql: SqlClient.SqlClient,
  input: ToolInput<"organize">,
) {
  return Effect.gen(function* () {
    const hasScopeChange =
      input.global !== undefined ||
      Boolean(input.checkout || input.project_id || input.worktree_id);
    const hasTagChange =
      input.tags !== undefined ||
      input.add_tags !== undefined ||
      input.remove_tags !== undefined;

    yield* core.ensure(
      hasScopeChange || hasTagChange,
      "specify scope or tag changes",
    );
    yield* core.ensure(
      !(
        input.tags !== undefined &&
        (input.add_tags !== undefined || input.remove_tags !== undefined)
      ),
      "specify tags or add_tags/remove_tags, not both",
    );

    const explicitTags =
      input.tags !== undefined ? yield* core.parseTags(input.tags) : undefined;
    const addTags = yield* core.parseTags(input.add_tags);
    const removeTags = new Set(yield* core.parseTags(input.remove_tags));

    return yield* core.runIdempotentWrite(
      sql,
      "threads.organize",
      input,
      (tx) =>
        Effect.gen(function* () {
          const thread = yield* core.requireThread(tx, input.thread_id);
          const resolvedTarget = yield* resolveTargetScope(tx, input, false);
          const nextProjectId = resolvedTarget
            ? resolvedTarget.project_id
            : thread.project_id;
          const nextWorktreeId = resolvedTarget
            ? resolvedTarget.worktree_id
            : thread.worktree_id;
          const scopeChanged =
            nextProjectId !== thread.project_id ||
            nextWorktreeId !== thread.worktree_id;
          const now = yield* Clock.currentTimeMillis;

          if (scopeChanged) {
            yield* core.execSql(
              tx,
              "UPDATE threads SET project_id=?,worktree_id=? WHERE id=?",
              nextProjectId,
              nextWorktreeId,
              thread.id,
            );
            yield* core.appendChange(
              tx,
              "thread.moved",
              thread.id,
              {
                project_id: thread.project_id,
                worktree_id: thread.worktree_id,
                id: thread.id,
              },
              false,
              now,
            );
            yield* core.appendChange(
              tx,
              "thread.moved",
              thread.id,
              {
                project_id: nextProjectId,
                worktree_id: nextWorktreeId,
                id: thread.id,
              },
              false,
              now,
            );
          }

          if (hasTagChange) {
            const nextTags =
              explicitTags ??
              (yield* core.parseTags([
                ...thread.tags.filter((tag) => !removeTags.has(tag)),
                ...addTags,
              ]));
            if (yield* core.setThreadTags(tx, thread.id, nextTags)) {
              yield* core.appendChange(
                tx,
                "thread.tagged",
                thread.id,
                {
                  project_id: nextProjectId,
                  worktree_id: nextWorktreeId,
                  id: thread.id,
                },
                false,
                now,
              );
            }
          }

          return {
            thread: yield* core.requireThread(tx, thread.id),
            cursor: yield* core.currentChangeSeq(tx),
          };
        }),
    );
  });
}
