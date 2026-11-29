import { execFile } from "node:child_process";

export const operations = [
  "requests.read",
  "requests.context",
  "list",
  "read",
  "create",
  "reply",
  "finish",
  "publish",
  "attach",
  "comparison",
  "revise",
] as const;

type Operation = (typeof operations)[number];
type Input = Record<string, unknown>;

type Thread = {
  id: string;
  inbox?: string;
  project: string;
  title: string;
  unread: boolean;
  resolved: boolean;
  messages: unknown[];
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
  operation: Operation | "revision" | `v2.${string}`,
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

// Pi supplies project context and session attribution for its convenience tool.
// Executor checks authorization and applies each operation's domain rules.
export async function callCommentry(
  cwd: string,
  project: string,
  sessionId: string,
  action: Operation,
  args: Input,
  signal?: AbortSignal,
) {
  const { project: requested, inbox, ...input } = args;
  if (requested !== undefined && requested !== project)
    throw new Error("Pi tool is scoped to the current project");
  if (inbox !== undefined && (typeof inbox !== "string" || !inbox))
    throw new Error("inbox must be a nonempty name");

  const request = action === "requests.read" || action === "requests.context";
  if (inbox && (request || action === "finish"))
    throw new Error("Named inboxes do not support agent delivery");

  if (action === "list") {
    const threads = await callExecutor<Thread[]>(
      cwd,
      action,
      { ...input, ...(inbox ? { inbox } : { project }) },
      signal,
    );
    return threads.map(
      ({ messages, id, inbox, project, title, unread, resolved }) => ({
        id,
        inbox,
        project,
        title,
        unread,
        resolved,
        message_count: messages.length,
      }),
    );
  }

  if (request || action === "create" || action === "publish") {
    input.project = project;
    if (inbox) input.inbox = inbox;
  } else if (input.thread !== undefined) {
    const thread = await callExecutor<Thread>(
      cwd,
      "read",
      { thread: input.thread },
      signal,
    );
    if (
      inbox
        ? thread.inbox !== inbox
        : thread.project !== project || thread.inbox
    )
      throw new Error("Thread belongs to another project or inbox");
    if (action === "read") return thread;
  }

  if (action !== "read" && action !== "requests.context") {
    input.session = { harness: "pi", id: sessionId };
    if (action !== "requests.read") input.author ??= "pi";
  }
  return callExecutor(cwd, action, input, signal);
}
