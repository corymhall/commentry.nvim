import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { join } from "node:path";

export type Scope = {
  workspace: string;
  project_id: string;
  identity?: string;
};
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

export async function readBinding(
  project: string,
  env = process.env,
): Promise<Scope> {
  const key = createHash("sha256")
    .update(JSON.stringify([project]))
    .digest("hex");
  const path = join(
    env.XDG_STATE_HOME || join(homedir(), ".local", "state"),
    env.NVIM_APPNAME || "nvim",
    "commentry",
    "v2",
    `binding-${key}.json`,
  );
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      throw new Error(
        "Bind this checkout in Neovim with :Commentry inbox bind, then reopen /threads.",
      );
    throw error;
  }
  const value: Partial<Scope> | null = JSON.parse(raw);
  if (
    !value ||
    typeof value.workspace !== "string" ||
    !value.workspace ||
    typeof value.project_id !== "string" ||
    !value.project_id ||
    (value.identity != null && typeof value.identity !== "string")
  ) {
    throw new Error("Invalid Commentry v2 checkout binding");
  }
  const { workspace, project_id, identity } = value;
  return { workspace, project_id, ...(identity ? { identity } : {}) };
}

export function ready(thread: Thread) {
  return thread.unsent && !thread.resolved && !thread.pending;
}

function notice(scope: Scope, items: Item[]) {
  return `COMMENTRY_BATCH_V2
Use the Commentry skill and discover the Commentry v2 request tools through Executor. For every item, fetch requests.get with the given workspace, identity if supplied, and request_id even if you already know the discussion. Only continue for an open request with the matching active, unexpired attempt_id. Read the submitted revisions using requests.history, and fetch saved evidence with anchors.evidence. Acknowledge the active attempt before acting. A repeated notice is not new work. For a later attempt generation, check for prior work before repeating actions. Renew the lease if needed.
Consider related discussions together in this same Pi session, but save each answer in its original thread with requests.finish, the matching attempt_id, and a durable key. Leave human read state, resolution and captures unchanged. Put only shared progress in Main.
${JSON.stringify({ workspace: scope.workspace, identity: scope.identity, items })}`;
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
      { project_id: this.scope.project_id, title, message: { body } },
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
      request_ids: ids,
      session_id: session,
      mode,
      lease_ms: 3600000,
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
