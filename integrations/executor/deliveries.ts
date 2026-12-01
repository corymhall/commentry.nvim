import type { Sql, SqlReader } from "apps";
import * as C from "./core.js";

function sendOne(
  tx: SqlReader,
  t: C.ThreadSummary,
  mode: "queue" | "steer",
  target: string | null,
  override?: string,
) {
  const msg = C.first<{ id: string; body: string }>(
    tx,
    "SELECT id,body FROM messages WHERE thread_id=? AND author_kind='human' ORDER BY seq DESC LIMIT 1",
    t.id,
  );
  const instructions = override ?? msg?.body;
  if (!instructions) return null;
  C.text(instructions, 16384, "instructions");
  if (t.status === "draft")
    tx.exec("UPDATE threads SET status='open' WHERE id=?", t.id);
  const state = target ? "sent" : "queued";
  const open = C.first<{ id: string; generation: number }>(
    tx,
    "SELECT id,generation FROM deliveries WHERE thread_id=? AND state IN ('queued','sent','working') LIMIT 1",
    t.id,
  );
  const delivery_id = open?.id ?? C.id(),
    seq = C.log(
      tx,
      state === "sent" ? "delivery.sent" : "delivery.queued",
      delivery_id,
      t,
    );
  const generation = open
    ? open.generation + 1
    : (tx
        .exec<{ g: number | null }>(
          "SELECT MAX(generation) AS g FROM deliveries WHERE thread_id=?",
          t.id,
        )
        .one().g ?? 0) + 1;
  if (open) {
    tx.exec(
      "UPDATE deliveries SET trigger_message_id=?,instructions=?,mode=?,state=?,generation=?,target_session=?,updated_seq=? WHERE id=?",
      msg?.id ?? null,
      instructions,
      mode,
      state,
      generation,
      target,
      seq,
      open.id,
    );
  } else {
    tx.exec(
      "INSERT INTO deliveries(id,thread_id,trigger_message_id,instructions,mode,state,generation,target_session,created_seq,updated_seq) VALUES (?,?,?,?,?,?,?,?,?,?)",
      delivery_id,
      t.id,
      msg?.id ?? null,
      instructions,
      mode,
      state,
      generation,
      target,
      seq,
      seq,
    );
  }
  return {
    thread_id: t.id,
    delivery_id,
    generation,
    state,
    mode,
    target_session: target,
  };
}

function activeDelivery(tx: SqlReader, deliveryId: string, generation: number) {
  const d = C.first(tx, "SELECT * FROM deliveries WHERE id=?", deliveryId);
  C.ok(d, "unknown delivery");
  C.ok(d.generation === generation, "stale delivery generation");
  C.ok(d.state === "sent" || d.state === "working", "delivery is not active");
  return { d, t: C.getThread(tx, d.thread_id as string) };
}

export async function deliveriesSend(
  sql: Sql,
  input: C.ScopeInput & {
    key: string;
    thread_id?: string;
    thread_ids?: readonly string[];
    include_drafts?: boolean;
    instructions?: string;
    mode?: "queue" | "steer";
    target_session?: string;
  },
) {
  const mode = input.mode ?? "queue",
    target = input.target_session
      ? C.text(input.target_session, 256, "target_session")
      : null;
  C.ok(mode === "queue" || mode === "steer", "invalid delivery mode");
  C.ok(
    mode !== "steer" || target !== null,
    "steer mode requires target_session",
  );
  if (input.instructions !== undefined) {
    C.ok(
      Boolean(input.thread_id),
      "instructions override requires a single thread_id",
    );
    C.text(input.instructions, 16384, "instructions");
  }
  C.ok(
    !(input.thread_id && input.thread_ids),
    "specify thread_id or thread_ids, not both",
  );
  return C.write(sql, "deliveries.send", input, (tx) => {
    const items: NonNullable<ReturnType<typeof sendOne>>[] = [],
      skipped_thread_ids: string[] = [];
    if (input.thread_id) {
      const sent = sendOne(
        tx,
        C.getThread(tx, input.thread_id),
        mode,
        target,
        input.instructions,
      );
      C.ok(sent, "no human message to send");
      return { items: [sent], skipped_thread_ids, cursor: C.head(tx) };
    }
    const ids = input.thread_ids
      ? (C.ok(
          input.thread_ids.length >= 1 &&
            input.thread_ids.length <= 25 &&
            new Set(input.thread_ids).size === input.thread_ids.length,
          "thread_ids requires 1 to 25 distinct IDs",
        ),
        input.thread_ids)
      : (() => {
          const s = C.resolveScope(tx, input);
          return s.empty
            ? []
            : C.all<{ id: string }>(
                tx,
                `SELECT t.id FROM threads t WHERE ${input.include_drafts === false ? "t.status='open'" : "t.status IN ('open','draft')"}${s.where("t")} ORDER BY t.created_at ASC, t.id ASC LIMIT 25`,
                ...s.args,
              ).map((r) => r.id);
        })();
    for (const tid of ids) {
      const t = C.getThread(tx, tid),
        sent =
          input.thread_ids || t.unsent ? sendOne(tx, t, mode, target) : null;
      if (sent) items.push(sent);
      else skipped_thread_ids.push(tid);
    }
    return { items, skipped_thread_ids, cursor: C.head(tx) };
  });
}

export async function deliveriesDeliverQueued(
  sql: Sql,
  input: C.ScopeInput & {
    key: string;
    target_session: string;
    mode?: "queue" | "steer";
    delivery_id?: string;
    thread_id?: string;
  },
) {
  const target = C.text(input.target_session, 256, "target_session");
  if (input.mode !== undefined)
    C.ok(
      input.mode === "queue" || input.mode === "steer",
      "invalid delivery mode",
    );
  return C.write(sql, "deliveries.deliver_queued", input, (tx) => {
    let where = "d.state='queued' AND t.status<>'discarded'";
    const args: string[] = [];
    if (input.delivery_id) {
      where += " AND d.id=?";
      args.push(input.delivery_id);
    } else if (input.thread_id) {
      where += " AND d.thread_id=?";
      args.push(input.thread_id);
    } else {
      const s = C.resolveScope(tx, input);
      if (s.empty) return { items: [], cursor: C.head(tx) };
      where += s.where("t");
      args.push(...s.args);
    }
    const rows = C.all(
      tx,
      `SELECT d.id,d.thread_id,t.project_id,t.worktree_id,d.generation,d.mode FROM deliveries d JOIN threads t ON t.id=d.thread_id WHERE ${where} ORDER BY d.created_seq ASC LIMIT 25`,
      ...args,
    );
    const items = rows.map((d) => {
      const generation = (d.generation as number) + 1,
        mode = input.mode ?? (d.mode as string);
      const seq = C.log(tx, "delivery.sent", d.id as string, {
        project_id: d.project_id as string,
        worktree_id: d.worktree_id as string | null,
        id: d.thread_id as string,
      });
      tx.exec(
        "UPDATE deliveries SET state='sent',generation=?,mode=?,target_session=?,updated_seq=? WHERE id=?",
        generation,
        mode,
        target,
        seq,
        d.id as string,
      );
      return {
        thread_id: d.thread_id,
        delivery_id: d.id,
        generation,
        state: "sent",
        mode,
        target_session: target,
      };
    });
    return { items, cursor: C.head(tx) };
  });
}

export async function deliveriesCancel(
  sql: Sql,
  input: {
    key: string;
    delivery_id?: string;
    thread_id?: string;
    queued_only?: boolean;
  },
) {
  C.ok(
    Boolean(input.delivery_id) !== Boolean(input.thread_id),
    "specify delivery_id or thread_id",
  );
  return C.write(sql, "deliveries.cancel", input, (tx) => {
    const d = input.delivery_id
      ? C.first(tx, "SELECT * FROM deliveries WHERE id=?", input.delivery_id)
      : C.first(
          tx,
          "SELECT * FROM deliveries WHERE thread_id=? AND state IN ('queued','sent','working') LIMIT 1",
          input.thread_id!,
        );
    C.ok(d, "unknown delivery");
    C.ok(
      d.state === "queued" || d.state === "sent" || d.state === "working",
      "delivery is not open",
    );
    if (input.queued_only)
      C.ok(d.state === "queued", "delivery is no longer queued");
    const t = C.getThread(tx, d.thread_id as string),
      cursor = C.log(tx, "delivery.canceled", d.id as string, t);
    tx.exec(
      "UPDATE deliveries SET state='canceled',updated_seq=? WHERE id=?",
      cursor,
      d.id as string,
    );
    return { delivery_id: d.id, thread_id: t.id, cursor };
  });
}

export function deliveriesGet(sql: SqlReader, input: { delivery_id: string }) {
  const delivery = C.first(
    sql,
    "SELECT * FROM deliveries WHERE id=?",
    input.delivery_id,
  );
  C.ok(delivery, "unknown delivery");
  const thread = C.getThread(sql, delivery.thread_id as string),
    snap = delivery.updated_seq as number;
  return {
    delivery,
    thread,
    messages: C.readMessages(sql, thread.id, snap),
    captures: C.readCaptures(sql, thread.id, snap),
  };
}

export async function deliveriesAck(
  sql: Sql,
  input: { key: string; delivery_id: string; generation: number },
) {
  C.int(input.generation, 1, Number.MAX_SAFE_INTEGER, "generation");
  return C.write(sql, "deliveries.ack", input, (tx) => {
    const { d, t } = activeDelivery(tx, input.delivery_id, input.generation);
    let cursor = C.head(tx);
    if (d.state === "sent") {
      cursor = C.log(tx, "delivery.working", d.id as string, t);
      tx.exec(
        "UPDATE deliveries SET state='working',updated_seq=? WHERE id=?",
        cursor,
        d.id as string,
      );
    }
    return {
      delivery_id: d.id,
      thread_id: t.id,
      generation: d.generation,
      state: "working",
      cursor,
    };
  });
}

export async function deliveriesFinish(
  sql: Sql,
  input: {
    key: string;
    delivery_id: string;
    generation: number;
    body: string;
    harness?: string;
  },
) {
  C.int(input.generation, 1, Number.MAX_SAFE_INTEGER, "generation");
  C.text(input.body, 16384, "message body");
  const harness = C.runtime(input.harness ?? "agent")!;
  return C.write(sql, "deliveries.finish", input, (tx) => {
    const { d, t } = activeDelivery(tx, input.delivery_id, input.generation),
      now = Date.now();
    const message = C.insertMessage(
      tx,
      t,
      "agent",
      harness,
      input.body,
      (d.trigger_message_id as string | null) ?? null,
      d.id as string,
      now,
    );
    const cursor = C.log(
      tx,
      "delivery.completed",
      d.id as string,
      t,
      true,
      now,
    );
    tx.exec(
      "UPDATE deliveries SET state='completed',result_message_id=?,updated_seq=? WHERE id=?",
      message.id as string,
      cursor,
      d.id as string,
    );
    return {
      delivery_id: d.id,
      thread_id: t.id,
      generation: d.generation,
      state: "completed",
      message,
      cursor,
    };
  });
}
