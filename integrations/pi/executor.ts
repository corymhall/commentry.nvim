import { execFile } from "node:child_process";

export const operations = [
  "list",
  "read",
  "create",
  "reply",
  "publish",
  "attach",
  "comparison",
] as const;

type Operation = (typeof operations)[number];
type Input = Record<string, unknown>;

export type CheckoutScope = {
  workspace?: string;
  identity?: string;
  project_id?: string;
  worktree_id?: string;
  checkout?: { repository_key: string; worktree_key: string; name: string };
};

type Thread = {
  id: string;
  project_id: string | null;
  worktree_id: string | null;
  last_change: number;
};

type Failure = string | { message?: string };

export async function runJSON(
  binary: string,
  args: string[],
  cwd: string,
  input?: Input,
  signal?: AbortSignal,
) {
  return new Promise<{ reply: unknown; failure?: string }>(
    (resolve, reject) => {
      const child = execFile(
        binary,
        args,
        { cwd, signal, timeout: 35000, maxBuffer: 16 * 1024 * 1024 },
        (error, stdout, stderr) => {
          const failure = error ? stderr.trim() || error.message : undefined;
          try {
            resolve({ reply: JSON.parse(stdout), failure });
          } catch {
            reject(
              new Error(
                stderr.trim() || failure || `Invalid JSON from ${binary}`,
              ),
            );
          }
        },
      );
      child.stdin?.on("error", () => {}); // execFile reports an early exit.
      child.stdin?.end(input === undefined ? undefined : JSON.stringify(input));
    },
  );
}

export async function callExecutor<T = unknown>(
  cwd: string,
  operation: `v2.${string}`,
  input: Input,
  signal?: AbortSignal,
) {
  const path = `tools.commentry.${operation}`;
  const { reply, failure } = await runJSON(
    "executor",
    ["call", path, "--input-file", "-"],
    cwd,
    input,
    signal,
  );
  return decodeExecutorResult<T>(path, reply, failure);
}

export function decodeExecutorResult<T>(
  path: string,
  reply: unknown,
  failure?: string,
): T {
  const response = reply as {
    status?: string;
    requestId?: string;
    error?: Failure;
    execution?: {
      ok?: boolean;
      error?: Failure;
      value?: { path?: string; ok?: boolean; error?: Failure; value?: T };
    };
  } | null;
  if (
    response?.status === "approval-required" ||
    response?.status === "input-required"
  ) {
    throw new Error(
      `Executor ${response.status} (${response.requestId}). Continue with executor resume.`,
    );
  }
  const outcome = response?.execution?.value;
  if (
    failure ||
    response?.status !== "completed" ||
    !response.execution?.ok ||
    !outcome?.ok ||
    outcome.path !== path ||
    !("value" in outcome)
  ) {
    const error =
      response?.error ?? response?.execution?.error ?? outcome?.error;
    throw new Error(
      (typeof error === "string" ? error : error?.message) ||
        failure ||
        `No successful result for ${path}. Check the inbox before retrying.`,
    );
  }
  return outcome.value as T;
}

// callCommentry is a checkout-scoped convenience adapter. Deliveries use the
// explicit workspace and attempt from the notification through Executor.
export async function callCommentry(
  cwd: string,
  scope: CheckoutScope,
  action: Operation,
  args: Input,
  signal?: AbortSignal,
) {
  const call = <T>(route: `v2.${string}`, input: Input) =>
    callExecutor<T>(
      cwd,
      route,
      { ...input, workspace: scope.workspace, identity: scope.identity },
      signal,
    );
  const destination = scope.checkout
    ? { checkout: scope.checkout, project_id: undefined }
    : { checkout: undefined, project_id: scope.project_id };
  if (action === "list") {
    if (!scope.project_id) return { items: [], next: null, snapshot: 0 };
    return call("v2.threads.list", {
      project_id: scope.project_id,
      worktree_id: scope.worktree_id,
      after_id: args.after_id,
      limit: args.limit,
    });
  }
  if (action !== "read" && (typeof args.key !== "string" || !args.key))
    throw new Error("Supply a durable v2 key for this write");
  const agent_runtime = "pi";
  if (action === "create")
    return call("v2.threads.create", {
      ...destination,
      agent_runtime,
      key: args.key,
      title: args.title,
      message: { body: args.body },
    });
  if (action === "publish") {
    if (!Array.isArray(args.items)) throw new Error("Provide review items");
    const items = args.items.map(({ item_key, title, message, anchors }) => ({
      item_key,
      title,
      message,
      anchors,
      ...destination,
    }));
    return call("v2.threads.publish", { key: args.key, agent_runtime, items });
  }
  if (typeof args.thread_id !== "string" || !scope.project_id)
    throw new Error("A thread ID in the current checkout is required");
  const { thread } = await call<{ thread: Thread }>("v2.threads.get", {
    thread_id: args.thread_id,
  });
  if (
    thread.project_id !== scope.project_id ||
    (scope.worktree_id && thread.worktree_id !== scope.worktree_id)
  )
    throw new Error("Thread belongs to another project or worktree");
  const thread_id = thread.id;
  switch (action) {
    case "read": {
      const history = await call("v2.messages.list", {
        thread_id,
        snapshot: args.snapshot ?? thread.last_change,
        after: args.after,
        limit: args.limit,
      });
      return { thread, history };
    }
    case "reply":
      return call("v2.messages.post", {
        thread_id,
        agent_runtime,
        key: args.key,
        body: args.body,
        reply_to: args.reply_to,
        anchors: args.anchors,
      });
    case "attach":
      return call("v2.threads.attach", {
        thread_id,
        key: args.key,
        anchor_id: args.anchor_id,
      });
    case "comparison":
      return call("v2.comparisons.create", {
        thread_id,
        key: args.key,
        before_id: args.before_id,
        after_id: args.after_id,
        label: args.label,
      });
  }
}
