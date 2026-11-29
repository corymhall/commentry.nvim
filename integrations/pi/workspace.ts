import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { callExecutor } from "./executor.ts";

export type Scope = {
  workspace: string;
  project_id: string;
  identity?: string;
};
export type Thread = {
  id: string;
  title: string;
  last_change: number;
  pending: boolean;
  resolved: boolean;
  unsent: boolean;
  unread: boolean;
  delivery?: string | null;
};
export type Message = {
  id: string;
  actor_id: string;
  agent: string | null;
  body: string;
  at: number;
};
type Request = {
  id: string;
  thread_id: string;
  state: string;
  recipient_session_id: string | null;
  mode: Mode;
  attempt?: { status: string } | null;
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

  static connect(cwd: string, scope: Scope, externalID: string) {
    return new Workspace(scope, externalID, (route, input, signal) =>
      callExecutor(cwd, route, input, signal),
    );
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

  async list(signal?: AbortSignal) {
    const threads: Thread[] = [];
    let after: string | null = null;
    do {
      const page: { items: Thread[]; next: string | null } = await this.read(
        "threads.list",
        {
          project_id: this.scope.project_id,
          ...(after ? { after_id: after } : {}),
          limit: 100,
        },
        signal,
      );
      threads.push(...page.items);
      after = page.next;
    } while (after);
    return threads.sort(
      (a, b) =>
        Number(a.resolved) - Number(b.resolved) ||
        b.last_change - a.last_change,
    );
  }

  viewer(signal?: AbortSignal) {
    return this.read<{ actor_id: string }>("members.me", {}, signal);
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

  async send(threads: Thread[], mode: Mode, submit: Submit) {
    const eligible = [
      ...new Map(threads.filter(ready).map((t) => [t.id, t])).values(),
    ];
    if (!eligible.length) return 0;
    const session = await this.sessionID();
    let count = 0;
    for (let offset = 0; offset < eligible.length; offset += 25) {
      try {
        const work: Request[] = [];
        for (const thread of eligible.slice(offset, offset + 25)) {
          const { id } = await this.write<{ id: string | null }>(
            "requests.send",
            {
              thread_id: thread.id,
              mode,
              recipient_session_id: session,
            },
          );
          if (!id) continue;
          const request = await this.read<Request>("requests.get", {
            request_id: id,
          });
          if (
            request.state === "open" &&
            request.recipient_session_id === session &&
            request.mode === mode &&
            (!request.attempt || request.attempt.status === "released")
          )
            work.push(request);
        }
        count += await this.dispatch(work, session, mode, submit);
      } catch (error) {
        throw new Error(
          `${count ? `${count} already submitted. ` : ""}${String(error)}`,
        );
      }
    }
    return count;
  }

  async deliverSaved(thread: Thread, submit: Submit) {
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
      count += await this.dispatch([req], session, req.mode, submit);
    return count;
  }

  private async dispatch(
    work: Request[],
    session: string,
    mode: Mode,
    submit: Submit,
  ) {
    const items: Item[] = [];
    try {
      for (const req of work) {
        const { attempt } = await this.write<{
          attempt: { id: string } | null;
        }>("requests.claim", {
          request_id: req.id,
          session_id: session,
          lease_ms: 3600000,
        });
        if (attempt)
          items.push({
            thread_id: req.thread_id,
            request_id: req.id,
            attempt_id: attempt.id,
          });
      }
    } catch (error) {
      // Nothing in this chunk reached Pi. Release only positively identified claims.
      const releases = await Promise.allSettled(
        items.map((x) =>
          this.write("requests.release", { attempt_id: x.attempt_id }),
        ),
      );
      if (releases.some((x) => x.status === "rejected"))
        throw new Error(
          `${String(error)} Some claims could not be released; inspect the inbox.`,
        );
      throw error;
    }
    if (items.length) {
      try {
        await submit(notice(this.scope, items), mode);
      } catch (error) {
        throw new Error(
          `Submission uncertain; inspect the session before retrying. ${String(error)}`,
        );
      }
    }
    return items.length;
  }
}
