import type { Sql, SqlReader } from "apps";
import type { ToolInput } from "./api.js";
import * as captures from "./captures.js";
import * as core from "./core.js";

function parseDeliveryMode(requestedMode?: "queue" | "steer") {
  const mode = requestedMode ?? "queue";
  core.assertCondition(
    mode === "queue" || mode === "steer",
    "invalid delivery mode",
  );
  return mode;
}

function sendSingleDelivery(
  tx: SqlReader,
  thread: core.ThreadSummary,
  mode: "queue" | "steer",
  targetSession: string | null,
  instructionsOverride?: string,
) {
  const openDelivery = core.queryFirst<{
    id: string;
    generation: number;
    instructions: string;
    trigger_message_id: string | null;
  }>(
    tx,
    "SELECT id,generation,instructions,trigger_message_id FROM deliveries WHERE thread_id=? AND state IN ('queued','sent','working') LIMIT 1",
    thread.id,
  );
  const latestHumanMessage = core.queryFirst<{ id: string; body: string }>(
    tx,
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

  core.requireText(instructions, 16384, "instructions");
  if (thread.status === "draft") {
    tx.exec("UPDATE threads SET status='open' WHERE id=?", thread.id);
  }

  const nextState = targetSession ? ("sent" as const) : ("queued" as const);
  const deliveryId = openDelivery?.id ?? core.generateId();
  const seq = core.appendChange(
    tx,
    `delivery.${nextState}`,
    deliveryId,
    thread,
  );

  let nextGeneration: number;
  if (openDelivery) {
    nextGeneration = openDelivery.generation + 1;
  } else {
    const previousMax = core.queryFirst<{ max_generation: number | null }>(
      tx,
      "SELECT MAX(generation) AS max_generation FROM deliveries WHERE thread_id=?",
      thread.id,
    );
    nextGeneration = (previousMax?.max_generation ?? 0) + 1;
  }

  const triggerMessageId =
    latestHumanMessage?.id ?? openDelivery?.trigger_message_id ?? null;

  tx.exec(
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
}

function requireActiveDelivery(
  tx: SqlReader,
  deliveryId: string,
  generation: number,
) {
  core.requireInteger(generation, 1, Number.MAX_SAFE_INTEGER, "generation");
  const delivery = core.queryFirst(
    tx,
    "SELECT * FROM deliveries WHERE id=?",
    deliveryId,
  );
  core.assertCondition(delivery, "unknown delivery");
  core.assertCondition(
    delivery.generation === generation,
    "stale delivery generation",
  );
  core.assertCondition(
    delivery.state === "sent" || delivery.state === "working",
    "delivery is not active",
  );
  return {
    delivery,
    thread: core.requireThread(tx, delivery.thread_id as string),
  };
}

export async function deliveriesSend(sql: Sql, input: ToolInput<"send">) {
  const mode = parseDeliveryMode(input.mode);
  const targetSession = input.target_session
    ? core.requireText(input.target_session, 256, "target_session")
    : null;

  core.assertCondition(
    mode !== "steer" || targetSession !== null,
    "steer mode requires target_session",
  );

  if (input.instructions !== undefined) {
    core.assertCondition(
      Boolean(input.thread_id),
      "instructions override requires a single thread_id",
    );
    core.requireText(input.instructions, 16384, "instructions");
  }

  core.assertCondition(
    !(input.thread_id && input.thread_ids),
    "specify thread_id or thread_ids, not both",
  );

  return core.runIdempotentWrite(sql, "deliveries.send", input, (tx) => {
    const scope = core.resolveScope(tx, input);
    const items: NonNullable<ReturnType<typeof sendSingleDelivery>>[] = [];
    const skippedThreadIds: string[] = [];

    if (input.thread_id) {
      const thread = core.requireThread(tx, input.thread_id);
      core.assertCondition(
        core.matchesScope(scope, thread),
        "thread is outside scope",
      );
      if (input.include_drafts === false && thread.status === "draft") {
        return {
          items,
          skipped_thread_ids: [thread.id],
          cursor: core.currentChangeSeq(tx),
        };
      }
      const sentDelivery = sendSingleDelivery(
        tx,
        thread,
        mode,
        targetSession,
        input.instructions,
      );
      core.assertCondition(sentDelivery, "no human message to send");
      return {
        items: [sentDelivery],
        skipped_thread_ids: skippedThreadIds,
        cursor: core.currentChangeSeq(tx),
      };
    }

    let threads: core.ThreadSummary[];
    if (input.thread_ids) {
      const uniqueThreadIds = new Set(input.thread_ids);
      core.assertCondition(
        input.thread_ids.length >= 1 &&
          input.thread_ids.length <= 25 &&
          uniqueThreadIds.size === input.thread_ids.length,
        "thread_ids requires 1 to 25 distinct IDs",
      );
      threads = input.thread_ids.map((threadId) => {
        const thread = core.requireThread(tx, threadId);
        core.assertCondition(
          core.matchesScope(scope, thread),
          "thread is outside scope",
        );
        return thread;
      });
    } else {
      const statusFilter =
        input.include_drafts === false
          ? "t.status='open'"
          : "t.status IN ('open','draft')";

      threads = scope.empty
        ? []
        : core
            .queryAll<{ id: string }>(
              tx,
              `SELECT t.id FROM (${core.THREAD_SELECT_SQL}) t WHERE ${statusFilter}${scope.where("t")} AND t.unsent=1 ORDER BY t.created_at ASC, t.id ASC LIMIT 25`,
              ...scope.args,
            )
            .map((row) => core.requireThread(tx, row.id));
    }

    for (const thread of threads) {
      if (input.include_drafts === false && thread.status === "draft") {
        skippedThreadIds.push(thread.id);
        continue;
      }
      const sentDelivery = sendSingleDelivery(tx, thread, mode, targetSession);
      if (sentDelivery) {
        items.push(sentDelivery);
      } else {
        skippedThreadIds.push(thread.id);
      }
    }

    return {
      items,
      skipped_thread_ids: skippedThreadIds,
      cursor: core.currentChangeSeq(tx),
    };
  });
}

export async function deliveriesDeliverQueued(
  sql: Sql,
  input: ToolInput<"deliver_queued">,
) {
  const targetSession = core.requireText(
    input.target_session,
    256,
    "target_session",
  );
  if (input.mode !== undefined) {
    parseDeliveryMode(input.mode);
  }
  core.assertCondition(
    !(input.delivery_id && input.thread_id),
    "specify delivery_id or thread_id, not both",
  );

  return core.runIdempotentWrite(
    sql,
    "deliveries.deliver_queued",
    input,
    (tx) => {
      const scope = core.resolveScope(tx, input);

      if (input.delivery_id) {
        const candidate = core.queryFirst<{
          id: string;
          project_id: string | null;
          worktree_id: string | null;
        }>(
          tx,
          "SELECT t.id,t.project_id,t.worktree_id FROM deliveries d JOIN threads t ON t.id=d.thread_id WHERE d.id=? AND t.status<>'discarded'",
          input.delivery_id,
        );
        if (candidate) {
          core.assertCondition(
            core.matchesScope(scope, candidate),
            "delivery is outside scope",
          );
        }
      } else if (input.thread_id) {
        const candidate = core.queryFirst<{
          id: string;
          project_id: string | null;
          worktree_id: string | null;
        }>(
          tx,
          "SELECT id,project_id,worktree_id FROM threads WHERE id=? AND status<>'discarded'",
          input.thread_id,
        );
        if (candidate) {
          core.assertCondition(
            core.matchesScope(scope, candidate),
            "thread is outside scope",
          );
        }
      }

      if (scope.empty) {
        return { items: [], cursor: core.currentChangeSeq(tx) };
      }

      let whereClause = `d.state='queued' AND t.status<>'discarded'${scope.where("t")}`;
      const queryParams: string[] = [...scope.args];

      if (input.delivery_id || input.thread_id) {
        whereClause += input.delivery_id ? " AND d.id=?" : " AND d.thread_id=?";
        queryParams.push((input.delivery_id ?? input.thread_id)!);
      }

      const queuedDeliveries = core.queryAll(
        tx,
        `SELECT d.id,d.thread_id,t.project_id,t.worktree_id,d.generation,d.mode FROM deliveries d JOIN threads t ON t.id=d.thread_id WHERE ${whereClause} ORDER BY d.created_seq ASC LIMIT 25`,
        ...queryParams,
      );

      const items = queuedDeliveries.map((delivery) => {
        const nextGeneration = (delivery.generation as number) + 1;
        const mode = input.mode ?? (delivery.mode as string);
        const deliveryId = delivery.id as string;
        const threadId = delivery.thread_id as string;

        const seq = core.appendChange(tx, "delivery.sent", deliveryId, {
          project_id: delivery.project_id as string | null,
          worktree_id: delivery.worktree_id as string | null,
          id: threadId,
        });

        tx.exec(
          "UPDATE deliveries SET state='sent',generation=?,mode=?,target_session=?,updated_seq=?,snapshot_seq=? WHERE id=?",
          nextGeneration,
          mode,
          targetSession,
          seq,
          seq,
          deliveryId,
        );

        return {
          thread_id: threadId,
          delivery_id: deliveryId,
          generation: nextGeneration,
          state: "sent",
          mode,
          target_session: targetSession,
        };
      });

      return { items, cursor: core.currentChangeSeq(tx) };
    },
  );
}

export async function deliveriesCancel(sql: Sql, input: ToolInput<"cancel">) {
  core.assertCondition(
    Boolean(input.delivery_id) !== Boolean(input.thread_id),
    "specify delivery_id or thread_id",
  );
  if (input.generation !== undefined) {
    core.requireInteger(
      input.generation,
      1,
      Number.MAX_SAFE_INTEGER,
      "generation",
    );
  }

  return core.runIdempotentWrite(sql, "deliveries.cancel", input, (tx) => {
    const delivery = core.queryFirst(
      tx,
      input.delivery_id
        ? "SELECT * FROM deliveries WHERE id=?"
        : "SELECT * FROM deliveries WHERE thread_id=? AND state IN ('queued','sent','working') LIMIT 1",
      (input.delivery_id ?? input.thread_id)!,
    );
    core.assertCondition(delivery, "unknown delivery");
    core.assertCondition(
      delivery.state === "queued" ||
        delivery.state === "sent" ||
        delivery.state === "working",
      "delivery is not open",
    );

    if (input.generation !== undefined) {
      core.assertCondition(
        delivery.generation === input.generation,
        "stale delivery generation",
      );
    }

    if (input.queued_only) {
      core.assertCondition(
        delivery.state === "queued",
        "delivery is no longer queued",
      );
    }

    const thread = core.requireThread(tx, delivery.thread_id as string);
    const deliveryId = delivery.id as string;
    const cursor = core.appendChange(
      tx,
      "delivery.canceled",
      deliveryId,
      thread,
    );

    tx.exec(
      "UPDATE deliveries SET state='canceled',updated_seq=? WHERE id=?",
      cursor,
      deliveryId,
    );

    return { delivery_id: deliveryId, thread_id: thread.id, cursor };
  });
}

export function deliveriesGet(sql: SqlReader, input: ToolInput<"get">) {
  const delivery = core.queryFirst(
    sql,
    "SELECT * FROM deliveries WHERE id=?",
    input.delivery_id,
  );
  core.assertCondition(delivery, "unknown delivery");

  const thread = core.requireThread(sql, delivery.thread_id as string);
  const snapshotSeq = (delivery.snapshot_seq ?? delivery.updated_seq) as number;

  return {
    delivery: { ...delivery, snapshot_seq: snapshotSeq },
    thread,
    messages: core.readThreadMessages(sql, thread.id, snapshotSeq),
    captures: captures.readThreadCaptures(sql, thread.id, snapshotSeq),
  };
}

export async function deliveriesAck(sql: Sql, input: ToolInput<"ack">) {
  return core.runIdempotentWrite(sql, "deliveries.ack", input, (tx) => {
    const { delivery, thread } = requireActiveDelivery(
      tx,
      input.delivery_id,
      input.generation,
    );
    const deliveryId = delivery.id as string;
    const snapshotSeq = (delivery.snapshot_seq ??
      delivery.updated_seq) as number;
    let cursor = core.currentChangeSeq(tx);
    let updatedSeq = delivery.updated_seq as number;

    if (delivery.state === "sent") {
      cursor = core.appendChange(tx, "delivery.working", deliveryId, thread);
      updatedSeq = cursor;
      tx.exec(
        "UPDATE deliveries SET state='working',updated_seq=? WHERE id=?",
        cursor,
        deliveryId,
      );
    }

    const updatedThread = core.requireThread(tx, thread.id);

    return {
      delivery_id: deliveryId,
      thread_id: thread.id,
      generation: delivery.generation,
      state: "working",
      delivery: {
        ...delivery,
        state: "working",
        updated_seq: updatedSeq,
        snapshot_seq: snapshotSeq,
      },
      thread: updatedThread,
      messages: core.readThreadMessages(tx, thread.id, snapshotSeq),
      captures: captures.readThreadCaptures(tx, thread.id, snapshotSeq),
      cursor,
    };
  });
}

export async function deliveriesFinish(sql: Sql, input: ToolInput<"finish">) {
  core.requireText(input.body, 16384, "message body");
  const harness = core.parseAgentRuntime(input.harness ?? "agent")!;

  return core.runIdempotentWrite(sql, "deliveries.finish", input, (tx) => {
    const { delivery, thread } = requireActiveDelivery(
      tx,
      input.delivery_id,
      input.generation,
    );
    const now = Date.now();
    const deliveryId = delivery.id as string;

    const message = core.insertMessage(
      tx,
      thread,
      "agent",
      harness,
      input.body,
      (delivery.trigger_message_id as string | null) ?? null,
      deliveryId,
      now,
    );

    const cursor = core.appendChange(
      tx,
      "delivery.completed",
      deliveryId,
      thread,
      true,
      now,
    );

    tx.exec(
      "UPDATE deliveries SET state='completed',result_message_id=?,updated_seq=? WHERE id=?",
      message.id as string,
      cursor,
      deliveryId,
    );

    return {
      delivery_id: deliveryId,
      thread_id: thread.id,
      generation: delivery.generation,
      state: "completed",
      message,
      cursor,
    };
  });
}
