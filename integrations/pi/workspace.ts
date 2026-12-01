import { randomUUID } from "node:crypto";
import type { ExecutorCall, ExecutorTool } from "./executor-client.ts";
import { type CheckoutScope, createTarget, scopeFilter } from "./executor.ts";

export type Mode = "queue" | "steer";
export type DeliveryState = "queued" | "sent" | "working";

export type ThreadDelivery = {
  id: string;
  state: DeliveryState;
  generation: number;
  mode: Mode;
  target_session: string | null;
};

export type Thread = {
  id: string;
  project_id: string;
  worktree_id: string | null;
  title: string;
  status: "draft" | "open" | "resolved";
  author_kind: "human" | "agent";
  author_label: string | null;
  seen_seq: number;
  last_seq: number;
  content_seq: number;
  origin_thread_id: string | null;
  created_at: number;
  unread: boolean;
  unsent: boolean;
  delivery: ThreadDelivery | null;
};

export type Message = {
  id: string;
  thread_id: string;
  seq: number;
  author_kind: "human" | "agent";
  author_label: string | null;
  body: string;
  reply_to_id: string | null;
  delivery_id: string | null;
  created_at: number;
  edited_at: number | null;
};

export type ThreadHistory = {
  id: string;
  cursor: number;
  content: number;
  messages: Message[];
};

export type ThreadCatalog = {
  items: Thread[];
  cursor: number;
};

export type ViewRequest = {
  after?: number;
  selected?: string;
  includeHistory: boolean;
  cached: Record<string, number>;
};

export type ViewRead =
  | { unchanged: true; cursor: number }
  | { catalog: ThreadCatalog; history?: ThreadHistory };

export type LocalThreads = {
  tracked: Set<string>;
  drafts: Map<string, { text: string; key: string }>;
  selected?: string;
  offsets: Map<string, number>;
  project: boolean;
};

export function localThreads(ids: Iterable<string>): LocalThreads {
  const tracked = new Set(ids);
  return {
    tracked,
    drafts: new Map(),
    offsets: new Map(),
    project: !tracked.size,
  };
}

export function ready(thread: Thread) {
  return thread.unsent && thread.status === "open";
}

export function canResend(thread: Thread) {
  return thread.status === "open" && thread.delivery?.state === "sent";
}

type Input = Record<string, unknown>;
type Submit = (prompt: string, mode: Mode) => unknown;
type BatchItem = {
  thread_id: string;
  delivery_id: string;
  generation: number;
};
type SyncPage =
  | { unchanged: true; cursor: number }
  | {
      unchanged: false;
      cursor: number;
      threads: Thread[];
      next: string | null;
      thread?: { summary: Thread; messages: Message[] };
    };
type DeliveryResult = {
  thread_id: string;
  delivery_id: string;
  generation: number;
  state: "queued" | "sent";
  mode: Mode;
  target_session: string | null;
};

export const batchNoticeBody = `COMMENTRY_BATCH
A Commentry delivery is waiting for this session. Use the Commentry skill and Executor tools.
For each item, call deliveries.ack with delivery_id, generation, and a durable key. It transitions sent to working and returns the pinned delivery, thread, messages, and captures; stop if it fails due to a stale generation or inactive delivery.
Save your answer with deliveries.finish using delivery_id, generation, body, optional harness, and a durable key. Leave captures, read state, and thread resolution unchanged.`;

export function formatBatchNotice(items: BatchItem[]) {
  return `${batchNoticeBody}\n${JSON.stringify({ items })}`;
}

export class Workspace {
  readonly scope: CheckoutScope;
  private readonly sessionID: string;
  private readonly call: ExecutorCall;

  constructor(scope: CheckoutScope, sessionID: string, call: ExecutorCall) {
    this.scope = scope;
    this.sessionID = sessionID;
    this.call = call;
  }

  private write<T>(
    tool: ExecutorTool,
    input: Input,
    key: string = randomUUID(),
  ) {
    return this.call<T>(tool, { ...input, key });
  }

  private async collect(
    first: Extract<SyncPage, { unchanged: false }>,
    signal?: AbortSignal,
  ) {
    const threads: Thread[] = [...first.threads];
    let next = first.next;
    const filter = scopeFilter(this.scope);
    while (next) {
      const page = await this.call<SyncPage>(
        "inbox.sync",
        { ...filter, after_id: next, limit: 100 },
        signal,
      );
      if (page.unchanged) break;
      threads.push(...page.threads);
      next = page.next;
    }
    return threads.sort((left, right) => {
      const resolvedOrder =
        Number(left.status === "resolved") -
        Number(right.status === "resolved");
      if (resolvedOrder !== 0) {
        return resolvedOrder;
      }
      return right.last_seq - left.last_seq;
    });
  }

  async view(request: ViewRequest, signal?: AbortSignal): Promise<ViewRead> {
    const prefetch =
      request.includeHistory && request.selected
        ? {
            thread_id: request.selected,
            known_content_seq: request.cached[request.selected],
          }
        : {};
    const result = await this.call<SyncPage>(
      "inbox.sync",
      {
        ...scopeFilter(this.scope),
        after: request.after,
        limit: 100,
        ...prefetch,
      },
      signal,
    );
    if (result.unchanged) return result;
    return {
      catalog: {
        items: await this.collect(result, signal),
        cursor: result.cursor,
      },
      history: result.thread
        ? {
            id: result.thread.summary.id,
            cursor: result.cursor,
            content: result.thread.summary.content_seq,
            messages: result.thread.messages,
          }
        : undefined,
    };
  }

  async thread(thread: Thread, signal?: AbortSignal): Promise<ThreadHistory> {
    const result = await this.call<{
      thread: Thread;
      messages: Message[];
      snapshot: number;
    }>("inbox.thread", { thread_id: thread.id }, signal);
    return {
      id: result.thread.id,
      cursor: result.snapshot,
      content: Math.min(result.thread.content_seq, result.snapshot),
      messages: result.messages,
    };
  }

  async create(title: string, body: string, key: string) {
    const result = await this.write<{ thread: Thread }>(
      "threads.create",
      { ...createTarget(this.scope), title, body },
      key,
    );
    return result.thread;
  }

  reply(thread: Thread, body: string, key: string) {
    return this.write("threads.reply", { thread_id: thread.id, body }, key);
  }

  seen(thread: Thread) {
    return this.write("threads.read_state", {
      thread_id: thread.id,
      seen_seq: thread.last_seq,
    });
  }

  resolve(thread: Thread) {
    return this.write("threads.resolve", {
      thread_id: thread.id,
      resolved: thread.status !== "resolved",
    });
  }

  private async notify(
    items: DeliveryResult[],
    mode: Mode,
    submit: Submit,
    onSubmitted?: (id: string) => void,
  ) {
    const batch: BatchItem[] = items.map(
      ({ thread_id, delivery_id, generation }) => ({
        thread_id,
        delivery_id,
        generation,
      }),
    );
    if (!batch.length) return 0;
    try {
      await submit(formatBatchNotice(batch), mode);
    } catch (error) {
      throw new Error(
        `Submission uncertain; inspect the session before retrying. ${String(error)}`,
      );
    }
    for (const item of batch) onSubmitted?.(item.thread_id);
    return batch.length;
  }

  async send(
    threads: Thread[],
    mode: Mode,
    submit: Submit,
    onSubmitted?: (id: string) => void,
  ) {
    const eligible = [
      ...new Map(
        threads.filter(ready).map((thread) => [thread.id, thread]),
      ).values(),
    ];
    if (!eligible.length) {
      return 0;
    }
    let submittedCount = 0;
    const skippedThreadIds: string[] = [];
    for (let offset = 0; offset < eligible.length; offset += 25) {
      try {
        const { items, skipped_thread_ids = [] } = await this.write<{
          items: DeliveryResult[];
          skipped_thread_ids?: string[];
        }>("deliveries.send", {
          ...scopeFilter(this.scope),
          thread_ids: eligible.slice(offset, offset + 25).map(({ id }) => id),
          include_drafts: false,
          mode,
          target_session: this.sessionID,
        });
        submittedCount += await this.notify(items, mode, submit, onSubmitted);
        skippedThreadIds.push(...skipped_thread_ids);
      } catch (error) {
        throw new Error(
          `${submittedCount ? `${submittedCount} already submitted. ` : ""}${String(error)}`,
        );
      }
    }
    if (skippedThreadIds.length) {
      throw new Error(
        `${submittedCount ? `${submittedCount} already submitted. ` : ""}Skipped ${skippedThreadIds.length} thread(s) without a human message.`,
      );
    }
    return submittedCount;
  }

  async resend(
    thread: Thread,
    mode: Mode,
    submit: Submit,
    onSubmitted?: (id: string) => void,
  ) {
    if (!canResend(thread)) {
      return 0;
    }
    const { items } = await this.write<{ items: DeliveryResult[] }>(
      "deliveries.send",
      {
        ...scopeFilter(this.scope),
        thread_id: thread.id,
        include_drafts: false,
        mode,
        target_session: this.sessionID,
      },
    );
    return this.notify(items, mode, submit, onSubmitted);
  }

  async deliverQueued(
    thread: Thread,
    submit: Submit,
    onSubmitted?: (id: string) => void,
  ) {
    const { items } = await this.write<{ items: DeliveryResult[] }>(
      "deliveries.deliver_queued",
      {
        ...scopeFilter(this.scope),
        thread_id: thread.id,
        target_session: this.sessionID,
      },
    );
    if (!items.length) return 0;
    return this.notify(items, items[0]!.mode, submit, onSubmitted);
  }

  async deliverSaved(
    thread: Thread,
    submit: Submit,
    onSubmitted?: (id: string) => void,
  ) {
    if (thread.status === "open" && thread.delivery?.state === "sent") {
      return this.resend(thread, thread.delivery.mode, submit, onSubmitted);
    }
    return this.deliverQueued(thread, submit, onSubmitted);
  }
}
