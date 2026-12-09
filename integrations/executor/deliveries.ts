import { Clock, Effect } from "effect";
import type { SqlClient } from "effect/sql";
import type { ToolInput } from "./api.ts";
import * as captures from "./captures.ts";
import * as core from "./core.ts";

type DispatchItem = {
  readonly thread_id: string;
  readonly delivery_id: string;
  readonly generation: number;
  readonly state: "queued" | "sent";
  readonly mode: "queue" | "steer";
  readonly target_session: string | null;
};

function parseDeliveryMode(
  requestedMode?: "queue" | "steer",
): Effect.Effect<"queue" | "steer", core.CommentryError> {
  const mode = requestedMode ?? "queue";
  if (mode !== "queue" && mode !== "steer") {
    return core.fail("invalid delivery mode");
  }
  return Effect.succeed(mode);
}

function sendSingleDelivery(
  sql: SqlClient.SqlClient,
  thread: core.ThreadSummary,
  mode: "queue" | "steer",
  targetSession: string | null,
  instructionsOverride?: string,
): Effect.Effect<DispatchItem | null, core.CommentryError> {
  return Effect.gen(function* () {
    const openDelivery = yield* core.queryFirst<{
      id: string;
      generation: number;
      instructions: string;
      trigger_message_id: string | null;
    }>(
      sql,
      "SELECT id,generation,instructions,trigger_message_id FROM deliveries WHERE thread_id=? AND state IN ('queued','sent','working') LIMIT 1",
      thread.id,
    );
    const latestHumanMessage = yield* core.queryFirst<{
      id: string;
      body: string;
    }>(
      sql,
      "SELECT id,body FROM messages WHERE thread_id=? AND author_kind='human' ORDER BY seq DESC LIMIT 1",
      thread.id,
    );
    const instructions =
      instructionsOverride ??
      latestHumanMessage?.body ??
      openDelivery?.instructions;
    if (!instructions) {
      return null;
    }

    yield* core.requireText(instructions, 16384, "instructions");
    if (thread.status === "draft") {
      yield* core.execSql(
        sql,
        "UPDATE threads SET status='open' WHERE id=?",
        thread.id,
      );
    }

    const nextState = targetSession ? ("sent" as const) : ("queued" as const);
    const deliveryId = openDelivery?.id ?? core.generateId();
    const seq = yield* core.appendChange(
      sql,
      `delivery.${nextState}`,
      deliveryId,
      thread,
    );

    let nextGeneration: number;
    if (openDelivery) {
      nextGeneration = openDelivery.generation + 1;
    } else {
      const previousMax = yield* core.queryFirst<{
        max_generation: number | null;
      }>(
        sql,
        "SELECT MAX(generation) AS max_generation FROM deliveries WHERE thread_id=?",
        thread.id,
      );
      nextGeneration = (previousMax?.max_generation ?? 0) + 1;
    }

    const triggerMessageId =
      latestHumanMessage?.id ?? openDelivery?.trigger_message_id ?? null;

    yield* core.execSql(
      sql,
      `INSERT INTO deliveries(id,thread_id,trigger_message_id,instructions,mode,state,generation,target_session,created_seq,updated_seq,snapshot_seq)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET trigger_message_id=excluded.trigger_message_id,instructions=excluded.instructions,
         mode=excluded.mode,state=excluded.state,generation=excluded.generation,target_session=excluded.target_session,
         updated_seq=excluded.updated_seq,snapshot_seq=excluded.snapshot_seq`,
      deliveryId,
      thread.id,
      triggerMessageId,
      instructions,
      mode,
      nextState,
      nextGeneration,
      targetSession,
      seq,
      seq,
      seq,
    );

    return {
      thread_id: thread.id,
      delivery_id: deliveryId,
      generation: nextGeneration,
      state: nextState,
      mode,
      target_session: targetSession,
    };
  });
}

function requireActiveDelivery(
  sql: SqlClient.SqlClient,
  deliveryId: string,
  generation: number,
) {
  return Effect.gen(function* () {
    yield* core.requireInteger(
      generation,
      1,
      Number.MAX_SAFE_INTEGER,
      "generation",
    );
    const delivery = yield* core.ensureDefined(
      yield* core.queryFirst<core.DeliveryRecord>(
        sql,
        "SELECT * FROM deliveries WHERE id=?",
        deliveryId,
      ),
      "unknown delivery",
    );
    yield* core.ensure(
      delivery.generation === generation,
      "stale delivery generation",
    );
    yield* core.ensure(
      delivery.state === "sent" || delivery.state === "working",
      "delivery is not active",
    );
    return {
      delivery,
      thread: yield* core.requireThread(sql, delivery.thread_id),
    };
  });
}

export function deliveriesSend(
  sql: SqlClient.SqlClient,
  input: ToolInput<"send">,
) {
  return Effect.gen(function* () {
    const mode = yield* parseDeliveryMode(input.mode);
    const targetSession = input.target_session
      ? yield* core.requireText(input.target_session, 256, "target_session")
      : null;

    yield* core.ensure(
      mode !== "steer" || targetSession !== null,
      "steer mode requires target_session",
    );

    if (input.instructions !== undefined) {
      yield* core.ensure(
        Boolean(input.thread_id),
        "instructions override requires a single thread_id",
      );
      yield* core.requireText(input.instructions, 16384, "instructions");
    }

    yield* core.ensure(
      !(input.thread_id && input.thread_ids),
      "specify thread_id or thread_ids, not both",
    );

    return yield* core.runIdempotentWrite(sql, "deliveries.send", input, (tx) =>
      Effect.gen(function* () {
        const scope = yield* core.resolveScope(tx, input);
        const items: DispatchItem[] = [];
        const skippedThreadIds: string[] = [];

        if (input.thread_id) {
          const thread = yield* core.requireThread(tx, input.thread_id);
          yield* core.ensure(
            core.matchesScope(scope, thread),
            "thread is outside scope",
          );
          if (input.include_drafts === false && thread.status === "draft") {
            return {
              items,
              skipped_thread_ids: [thread.id],
              cursor: yield* core.currentChangeSeq(tx),
            };
          }
          const sentDelivery = yield* core.ensureDefined(
            yield* sendSingleDelivery(
              tx,
              thread,
              mode,
              targetSession,
              input.instructions,
            ),
            "no human message to send",
          );
          return {
            items: [sentDelivery],
            skipped_thread_ids: skippedThreadIds,
            cursor: yield* core.currentChangeSeq(tx),
          };
        }

        let threads: core.ThreadSummary[];
        if (input.thread_ids) {
          const uniqueThreadIds = new Set(input.thread_ids);
          yield* core.ensure(
            input.thread_ids.length >= 1 &&
              input.thread_ids.length <= 25 &&
              uniqueThreadIds.size === input.thread_ids.length,
            "thread_ids requires 1 to 25 distinct IDs",
          );
          threads = yield* Effect.forEach(input.thread_ids, (threadId) =>
            Effect.gen(function* () {
              const thread = yield* core.requireThread(tx, threadId);
              yield* core.ensure(
                core.matchesScope(scope, thread),
                "thread is outside scope",
              );
              return thread;
            }),
          );
        } else {
          const statusFilter =
            input.include_drafts === false
              ? "t.status='open'"
              : "t.status IN ('open','draft')";

          threads = scope.empty
            ? []
            : yield* Effect.forEach(
                yield* core.queryAll<{ id: string }>(
                  tx,
                  `SELECT t.id FROM (${core.THREAD_SELECT_SQL}) t WHERE ${statusFilter}${scope.where("t")} AND t.unsent=1 ORDER BY t.created_at ASC, t.id ASC LIMIT 25`,
                  ...scope.args,
                ),
                (row) => core.requireThread(tx, row.id),
              );
        }

        for (const thread of threads) {
          if (input.include_drafts === false && thread.status === "draft") {
            skippedThreadIds.push(thread.id);
            continue;
          }
          const sentDelivery = yield* sendSingleDelivery(
            tx,
            thread,
            mode,
            targetSession,
          );
          if (sentDelivery) {
            items.push(sentDelivery);
          } else {
            skippedThreadIds.push(thread.id);
          }
        }

        return {
          items,
          skipped_thread_ids: skippedThreadIds,
          cursor: yield* core.currentChangeSeq(tx),
        };
      }),
    );
  });
}

export function deliveriesDeliverQueued(
  sql: SqlClient.SqlClient,
  input: ToolInput<"deliver_queued">,
) {
  return Effect.gen(function* () {
    const targetSession = yield* core.requireText(
      input.target_session,
      256,
      "target_session",
    );
    if (input.mode !== undefined) {
      yield* parseDeliveryMode(input.mode);
    }
    yield* core.ensure(
      !(input.delivery_id && input.thread_id),
      "specify delivery_id or thread_id, not both",
    );

    return yield* core.runIdempotentWrite(
      sql,
      "deliveries.deliver_queued",
      input,
      (tx) =>
        Effect.gen(function* () {
          const scope = yield* core.resolveScope(tx, input);

          if (input.delivery_id) {
            const candidate = yield* core.queryFirst<{
              id: string;
              project_id: string | null;
              worktree_id: string | null;
            }>(
              tx,
              "SELECT t.id,t.project_id,t.worktree_id FROM deliveries d JOIN threads t ON t.id=d.thread_id WHERE d.id=? AND t.status<>'discarded'",
              input.delivery_id,
            );
            if (candidate) {
              yield* core.ensure(
                core.matchesScope(scope, candidate),
                "delivery is outside scope",
              );
            }
          } else if (input.thread_id) {
            const candidate = yield* core.queryFirst<{
              id: string;
              project_id: string | null;
              worktree_id: string | null;
            }>(
              tx,
              "SELECT id,project_id,worktree_id FROM threads WHERE id=? AND status<>'discarded'",
              input.thread_id,
            );
            if (candidate) {
              yield* core.ensure(
                core.matchesScope(scope, candidate),
                "thread is outside scope",
              );
            }
          }

          if (scope.empty) {
            return { items: [], cursor: yield* core.currentChangeSeq(tx) };
          }

          let whereClause = `d.state='queued' AND t.status<>'discarded'${scope.where("t")}`;
          const queryParams: string[] = [...scope.args];

          if (input.delivery_id || input.thread_id) {
            whereClause += input.delivery_id
              ? " AND d.id=?"
              : " AND d.thread_id=?";
            queryParams.push((input.delivery_id ?? input.thread_id)!);
          }

          const queuedDeliveries = yield* core.queryAll<{
            id: string;
            thread_id: string;
            project_id: string | null;
            worktree_id: string | null;
            generation: number;
            mode: "queue" | "steer";
          }>(
            tx,
            `SELECT d.id,d.thread_id,t.project_id,t.worktree_id,d.generation,d.mode FROM deliveries d JOIN threads t ON t.id=d.thread_id WHERE ${whereClause} ORDER BY d.created_seq ASC LIMIT 25`,
            ...queryParams,
          );

          const items = yield* Effect.forEach(queuedDeliveries, (delivery) =>
            Effect.gen(function* () {
              const nextGeneration = delivery.generation + 1;
              const mode = input.mode ?? delivery.mode;

              const seq = yield* core.appendChange(
                tx,
                "delivery.sent",
                delivery.id,
                {
                  project_id: delivery.project_id,
                  worktree_id: delivery.worktree_id,
                  id: delivery.thread_id,
                },
              );

              yield* core.execSql(
                tx,
                "UPDATE deliveries SET state='sent',generation=?,mode=?,target_session=?,updated_seq=?,snapshot_seq=? WHERE id=?",
                nextGeneration,
                mode,
                targetSession,
                seq,
                seq,
                delivery.id,
              );

              return {
                thread_id: delivery.thread_id,
                delivery_id: delivery.id,
                generation: nextGeneration,
                state: "sent" as const,
                mode,
                target_session: targetSession,
              };
            }),
          );

          return { items, cursor: yield* core.currentChangeSeq(tx) };
        }),
    );
  });
}

export function deliveriesCancel(
  sql: SqlClient.SqlClient,
  input: ToolInput<"cancel">,
) {
  return Effect.gen(function* () {
    yield* core.ensure(
      Boolean(input.delivery_id) !== Boolean(input.thread_id),
      "specify delivery_id or thread_id",
    );
    if (input.generation !== undefined) {
      yield* core.requireInteger(
        input.generation,
        1,
        Number.MAX_SAFE_INTEGER,
        "generation",
      );
    }

    return yield* core.runIdempotentWrite(
      sql,
      "deliveries.cancel",
      input,
      (tx) =>
        Effect.gen(function* () {
          const delivery = yield* core.ensureDefined(
            yield* core.queryFirst<core.DeliveryRecord>(
              tx,
              input.delivery_id
                ? "SELECT * FROM deliveries WHERE id=?"
                : "SELECT * FROM deliveries WHERE thread_id=? AND state IN ('queued','sent','working') LIMIT 1",
              yield* core.ensureDefined(
                input.delivery_id ?? input.thread_id,
                "specify delivery_id or thread_id",
              ),
            ),
            "unknown delivery",
          );
          yield* core.ensure(
            delivery.state === "queued" ||
              delivery.state === "sent" ||
              delivery.state === "working",
            "delivery is not open",
          );

          if (input.generation !== undefined) {
            yield* core.ensure(
              delivery.generation === input.generation,
              "stale delivery generation",
            );
          }

          if (input.queued_only) {
            yield* core.ensure(
              delivery.state === "queued",
              "delivery is no longer queued",
            );
          }

          const thread = yield* core.requireThread(tx, delivery.thread_id);
          const deliveryId = delivery.id;
          const cursor = yield* core.appendChange(
            tx,
            "delivery.canceled",
            deliveryId,
            thread,
          );

          yield* core.execSql(
            tx,
            "UPDATE deliveries SET state='canceled',updated_seq=? WHERE id=?",
            cursor,
            deliveryId,
          );

          return { delivery_id: deliveryId, thread_id: thread.id, cursor };
        }),
    );
  });
}

export function deliveriesGet(
  sql: SqlClient.SqlClient,
  input: ToolInput<"get">,
) {
  return core.runReadTransaction(
    sql,
    Effect.gen(function* () {
      const delivery = yield* core.ensureDefined(
        yield* core.queryFirst<core.DeliveryRecord>(
          sql,
          "SELECT * FROM deliveries WHERE id=?",
          input.delivery_id,
        ),
        "unknown delivery",
      );

      const thread = yield* core.requireThread(sql, delivery.thread_id);
      const snapshotSeq = delivery.snapshot_seq;

      return {
        delivery,
        thread,
        messages: yield* core.readThreadMessages(sql, thread.id, snapshotSeq),
        captures: yield* captures.readThreadCaptures(
          sql,
          thread.id,
          snapshotSeq,
        ),
      };
    }),
  );
}

export function deliveriesAck(
  sql: SqlClient.SqlClient,
  input: ToolInput<"ack">,
) {
  return core.runIdempotentWrite(sql, "deliveries.ack", input, (tx) =>
    Effect.gen(function* () {
      const { delivery, thread } = yield* requireActiveDelivery(
        tx,
        input.delivery_id,
        input.generation,
      );
      const deliveryId = delivery.id;
      const snapshotSeq = delivery.snapshot_seq;
      let cursor = yield* core.currentChangeSeq(tx);
      let updatedSeq = delivery.updated_seq;

      if (delivery.state === "sent") {
        cursor = yield* core.appendChange(
          tx,
          "delivery.working",
          deliveryId,
          thread,
        );
        updatedSeq = cursor;
        yield* core.execSql(
          tx,
          "UPDATE deliveries SET state='working',updated_seq=? WHERE id=?",
          cursor,
          deliveryId,
        );
      }

      const updatedThread = yield* core.requireThread(tx, thread.id);

      return {
        delivery_id: deliveryId,
        thread_id: thread.id,
        generation: delivery.generation,
        state: "working" as const,
        delivery: {
          ...delivery,
          state: "working" as const,
          updated_seq: updatedSeq,
          snapshot_seq: snapshotSeq,
        },
        thread: updatedThread,
        messages: yield* core.readThreadMessages(tx, thread.id, snapshotSeq),
        captures: yield* captures.readThreadCaptures(
          tx,
          thread.id,
          snapshotSeq,
        ),
        cursor,
      };
    }),
  );
}

export function deliveriesFinish(
  sql: SqlClient.SqlClient,
  input: ToolInput<"finish">,
) {
  return Effect.gen(function* () {
    yield* core.requireText(input.body, 16384, "message body");
    const harness = (yield* core.parseAgentRuntime(input.harness ?? "agent"))!;

    return yield* core.runIdempotentWrite(
      sql,
      "deliveries.finish",
      input,
      (tx) =>
        Effect.gen(function* () {
          const { delivery, thread } = yield* requireActiveDelivery(
            tx,
            input.delivery_id,
            input.generation,
          );
          const now = yield* Clock.currentTimeMillis;
          const deliveryId = delivery.id;

          const message = yield* core.insertMessage(
            tx,
            thread,
            "agent",
            harness,
            input.body,
            delivery.trigger_message_id,
            deliveryId,
            now,
          );

          const cursor = yield* core.appendChange(
            tx,
            "delivery.completed",
            deliveryId,
            thread,
            true,
            now,
          );

          yield* core.execSql(
            tx,
            "UPDATE deliveries SET state='completed',result_message_id=?,updated_seq=? WHERE id=?",
            message.id,
            cursor,
            deliveryId,
          );

          return {
            delivery_id: deliveryId,
            thread_id: thread.id,
            generation: delivery.generation,
            state: "completed" as const,
            message,
            cursor,
          };
        }),
    );
  });
}
