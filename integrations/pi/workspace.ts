import { createHash, randomUUID } from "node:crypto";
import { hostname } from "node:os";
import type { CheckoutScope } from "./executor.ts";

export type Scope = CheckoutScope & { workspace: string; project_id: string };
export type Thread = {
  id: string;
  title: string;
  last_change: number;
  content_change?: number;
  pending: boolean;
  resolved: boolean;
  unsent: boolean;
  unread: boolean;
  delivery?: string | null;
  delivery_expires_in_ms?: number | null;
};
export type Message = {
  id: string;
  actor_id: string;
  agent: string | null;
  body: string;
  at: number;
};
export type ThreadHistory = {
  id: string;
  cursor: number;
  content?: number;
  messages: Message[];
};
export type ThreadCatalog = { items: Thread[]; cursor: number; viewer: string };
type ThreadPage = { items: Thread[]; next: string | null; snapshot: number };
export type ViewRequest = {
  after?: number;
  selected?: string;
  defaultSelection?: "project" | string[];
  includeHistory: boolean;
  cached: Record<string, number>;
};
export type ViewRead =
  | { unchanged: true; cursor?: number }
  | { catalog: ThreadCatalog; history?: ThreadHistory };
type InboxOpen =
  | { unchanged: true; cursor?: number }
  | {
      catalog: ThreadPage;
      viewer: { actor_id: string };
      thread?: Thread;
      history?: { items: Message[]; snapshot: number };
    };
type Request = {
  id: string;
  recipient_session_id: string | null;
  mode: Mode;
};
type Submit = (prompt: string, mode: Mode) => unknown;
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
type Input = Record<string, unknown>;
type Call = <T>(
  route: `v2.${string}`,
  input: Input,
  signal?: AbortSignal,
) => Promise<T>;
type Mode = "queue" | "steer";
type Item = { thread_id: string; request_id: string; attempt_id: string };

export function ready(thread: Thread) {
  return thread.unsent && !thread.resolved && !thread.pending;
}

export const defaultLeaseMs = 3600000;
export const batchNoticeBody = `COMMENTRY_BATCH_V2
A saved Commentry request is waiting for this session. Use the Commentry skill and discover the Commentry v2 request tools in Executor.
For each item, read requests.get using workspace, identity if supplied, and request_id even if you already know the discussion. Continue only if the request is open and its active attempt matches attempt_id and has not passed expires_at. Repeated notices are reminders, not new jobs.
Fetch the frozen messages with requests.history (request_id and thread_id) and the named anchors with anchors.evidence (anchor_ids). Page as needed. Use the saved instructions as the assignment; captures and messages are context. Acknowledge the attempt with requests.acknowledge and a durable key before taking action. Stop if the acknowledgement fails or the claim is lost. Renew the lease if needed.
If the attempt generation is greater than one, this is a retry or handoff of the same saved work. Check the session and worktree for partial or already completed work before repeating edits or commands.
Save the answer with requests.finish, using that same attempt_id, the answer body, and a durable key such as answer-<attempt_id>. Do not answer only in terminal chat. Leave the original capture, human read state, and thread resolution unchanged.`;

function notice(scope: Scope, items: Item[]) {
  return `${batchNoticeBody}\n${JSON.stringify({ workspace: scope.workspace, identity: scope.identity, items })}`;
}

export class Workspace {
  readonly scope: Scope;
  private readonly externalID: string;
  private readonly call: Call;
  private session?: Promise<string>;

  constructor(scope: Scope, externalID: string, call: Call) {
    this.scope = scope;
    this.externalID = externalID;
    this.call = call;
  }

  private read<T>(route: string, input: Input, signal?: AbortSignal) {
    return this.call<T>(
      `v2.${route}`,
      {
        ...input,
        workspace: this.scope.workspace,
        identity: this.scope.identity,
      },
      signal,
    );
  }

  private write<T>(route: string, input: Input, key: string = randomUUID()) {
    return this.read<T>(route, { ...input, key });
  }

  private sessionID() {
    if (!this.session) {
      const host = hostname();
      const key = createHash("sha256")
        .update(`${host}\0pi\0${this.externalID}`)
        .digest("hex");
      this.session = this.write<{ id: string }>(
        "sessions.register",
        {
          runtime: "pi",
          host,
          external_id: this.externalID,
        },
        `pi-threadwork-${key}`,
      )
        .then(({ id }) => id)
        .catch((error) => {
          this.session = undefined;
          throw error;
        });
    }
    return this.session;
  }

  private page(after: string, signal?: AbortSignal) {
    return this.read<ThreadPage>(
      "threads.list",
      {
        project_id: this.scope.project_id,
        worktree_id: this.scope.worktree_id,
        after_id: after,
        limit: 100,
      },
      signal,
    );
  }

  private async collect(first: ThreadPage, signal?: AbortSignal) {
    const threads: Thread[] = [];
    let page = first;
    for (;;) {
      threads.push(...page.items);
      if (!page.next) break;
      page = await this.page(page.next, signal);
    }
    return threads.sort(
      (a, b) =>
        Number(a.resolved) - Number(b.resolved) ||
        b.last_change - a.last_change,
    );
  }

  async view(request: ViewRequest, signal?: AbortSignal): Promise<ViewRead> {
    const result = await this.read<InboxOpen>(
      "inbox.open",
      {
        project_id: this.scope.project_id,
        worktree_id: this.scope.worktree_id,
        after: request.after,
        thread_id: request.selected,
        fallback: request.defaultSelection && {
          order: "recent",
          ...(request.defaultSelection === "project"
            ? {}
            : { within: request.defaultSelection }),
        },
        history: request.includeHistory
          ? { order: "recent", known_content_versions: request.cached }
          : undefined,
      },
      signal,
    );
    if ("unchanged" in result) return result;
    const { catalog, viewer, thread, history } = result;
    return {
      catalog: {
        items: await this.collect(catalog, signal),
        cursor: catalog.snapshot,
        viewer: viewer.actor_id,
      },
      history:
        thread && history
          ? {
              id: thread.id,
              cursor: history.snapshot,
              ...(thread.content_change === undefined
                ? {}
                : { content: thread.content_change }),
              messages: history.items.reverse(),
            }
          : undefined,
    };
  }

  async recent(thread: Thread, signal?: AbortSignal) {
    const { items } = await this.read<{ items: Message[] }>(
      "messages.recent",
      {
        thread_id: thread.id,
        snapshot: thread.last_change,
        limit: 25,
      },
      signal,
    );
    return items.reverse();
  }

  create(title: string, body: string, key: string) {
    return this.write<{ id: string }>(
      "threads.create",
      {
        ...(this.scope.checkout
          ? { checkout: this.scope.checkout }
          : { project_id: this.scope.project_id }),
        title,
        message: { body },
      },
      key,
    );
  }

  reply(thread: Thread, body: string, key: string) {
    return this.write("messages.post", { thread_id: thread.id, body }, key);
  }

  seen(thread: Thread) {
    return this.write("threads.seen", {
      thread_id: thread.id,
      cursor: thread.last_change,
    });
  }

  resolve(thread: Thread) {
    return this.write("threads.resolve", {
      thread_id: thread.id,
      resolved: !thread.resolved,
    });
  }

  async send(
    threads: Thread[],
    mode: Mode,
    submit: Submit,
    onSubmitted?: (id: string) => void,
  ) {
    const eligible = [
      ...new Map(threads.filter(ready).map((t) => [t.id, t])).values(),
    ];
    if (!eligible.length) return 0;
    const session = await this.sessionID();
    let count = 0;
    const failures: string[] = [];
    for (let offset = 0; offset < eligible.length; offset += 25) {
      try {
        const { items } = await this.write<{
          items: {
            request_id: string | null;
            dispatchable?: boolean;
            error?: string;
          }[];
        }>("requests.send_batch", {
          project_id: this.scope.project_id,
          worktree_id: this.scope.worktree_id,
          thread_ids: eligible.slice(offset, offset + 25).map(({ id }) => id),
          mode,
          recipient_session_id: session,
          published_only: true,
        });
        count += await this.dispatch(
          items.flatMap(({ request_id, dispatchable }) =>
            request_id && dispatchable !== false ? [request_id] : [],
          ),
          session,
          mode,
          submit,
          onSubmitted,
        );
        failures.push(...items.flatMap(({ error }) => (error ? [error] : [])));
      } catch (error) {
        throw new Error(
          `${count ? `${count} already submitted. ` : ""}${[...failures, String(error)].join("; ")}`,
        );
      }
    }
    if (failures.length)
      throw new Error(
        `${count ? `${count} already submitted. ` : ""}${failures.join("; ")}`,
      );
    return count;
  }

  async deliverSaved(
    thread: Thread,
    submit: Submit,
    onSubmitted?: (id: string) => void,
  ) {
    const session = await this.sessionID();
    const work: Request[] = [];
    let after = 0;
    for (;;) {
      const page: { items: Request[]; cursor: number; has_more: boolean } =
        await this.read("requests.pending", {
          project_id: this.scope.project_id,
          worktree_id: this.scope.worktree_id,
          thread_id: thread.id,
          after,
          limit: 25,
        });
      work.push(
        ...page.items.filter((r) => r.recipient_session_id === session),
      );
      if (!page.has_more) break;
      after = page.cursor;
    }
    let count = 0;
    for (const req of work)
      count += await this.dispatch(
        [req.id],
        session,
        req.mode,
        submit,
        onSubmitted,
      );
    return count;
  }

  private async dispatch(
    ids: string[],
    session: string,
    mode: Mode,
    submit: Submit,
    onSubmitted?: (id: string) => void,
  ) {
    if (!ids.length) return 0;
    const batch = await this.write<{
      items: {
        thread_id: string | null;
        request_id: string;
        attempt_id: string | null;
      }[];
    }>("requests.claim_batch", {
      project_id: this.scope.project_id,
      worktree_id: this.scope.worktree_id,
      request_ids: ids,
      session_id: session,
      mode,
      lease_ms: defaultLeaseMs,
      exact_session: true,
    });
    const items: Item[] = batch.items.flatMap(
      ({ thread_id, request_id, attempt_id }) =>
        thread_id && attempt_id ? [{ thread_id, request_id, attempt_id }] : [],
    );
    if (items.length) {
      try {
        await submit(notice(this.scope, items), mode);
      } catch (error) {
        throw new Error(
          `Submission uncertain; inspect the session before retrying. ${String(error)}`,
        );
      }
      for (const item of items) onSubmitted?.(item.thread_id);
    }
    return items.length;
  }
}
