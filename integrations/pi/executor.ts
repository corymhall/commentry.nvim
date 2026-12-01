import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExecutorCall } from "./executor-client.ts";

export const operations = [
  "list",
  "read",
  "create",
  "reply",
  "resolve",
  "read_state",
] as const;

export type Operation = (typeof operations)[number];
type Input = Record<string, unknown>;

export type Checkout = {
  repo_key: string;
  worktree_key: string;
  name: string;
};

export type ScopeOverride = {
  project_id: string;
  worktree_id?: string;
  name?: string;
};

export type CheckoutScope = {
  project: string;
  directory: string;
  checkout: Checkout;
  override?: ScopeOverride;
  project_id?: string;
  worktree_id?: string;
};

export function executable() {
  const installed = join(homedir(), ".local/bin/commentry");
  return (
    process.env.COMMENTRY_EXECUTABLE ??
    (existsSync(installed) ? installed : "commentry")
  );
}

export async function runLocal<T>(
  cwd: string,
  args: string[],
  signal?: AbortSignal,
): Promise<T> {
  const { reply, failure } = await new Promise<{
    reply: unknown;
    failure?: string;
  }>((resolve, reject) => {
    execFile(
      executable(),
      args,
      { cwd, signal, timeout: 15000, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const detail = error ? stderr.trim() || error.message : undefined;
        try {
          resolve({ reply: JSON.parse(stdout), failure: detail });
        } catch {
          reject(
            new Error(
              stderr.trim() || detail || "Invalid JSON from commentry CLI",
            ),
          );
        }
      },
    );
  });
  const response = reply as { ok?: boolean; result?: T; error?: string } | null;
  if (failure || !response?.ok) {
    throw new Error(
      response?.error || failure || "Local Commentry command failed",
    );
  }
  return response.result as T;
}

export function checkoutScope(
  cwd: string,
  project = cwd,
  signal?: AbortSignal,
) {
  return runLocal<CheckoutScope>(cwd, ["scope", "--project", project], signal);
}

export function scopeFilter(scope: CheckoutScope): Input {
  if (scope.override?.project_id) {
    return scope.override.worktree_id
      ? {
          project_id: scope.override.project_id,
          worktree_id: scope.override.worktree_id,
        }
      : { project_id: scope.override.project_id };
  }
  return {
    repo_key: scope.checkout.repo_key,
    worktree_key: scope.checkout.worktree_key,
  };
}

export function createTarget(scope: CheckoutScope): Input {
  if (scope.override?.project_id) {
    return scope.override.worktree_id
      ? {
          project_id: scope.override.project_id,
          worktree_id: scope.override.worktree_id,
        }
      : { project_id: scope.override.project_id };
  }
  return { checkout: scope.checkout };
}

export function isWorktreeScoped(scope: CheckoutScope) {
  return !scope.override?.project_id || Boolean(scope.override.worktree_id);
}

type ResolvedScopeIds = {
  project_id: string | null;
  worktree_id: string | null;
  worktreeScoped: boolean;
};

async function resolveScopeIds(
  call: ExecutorCall,
  scope: CheckoutScope,
  signal?: AbortSignal,
): Promise<ResolvedScopeIds> {
  if (scope.override?.project_id) {
    return {
      project_id: scope.override.project_id,
      worktree_id: scope.override.worktree_id ?? null,
      worktreeScoped: Boolean(scope.override.worktree_id),
    };
  }
  if (scope.project_id && scope.worktree_id) {
    return {
      project_id: scope.project_id,
      worktree_id: scope.worktree_id,
      worktreeScoped: true,
    };
  }
  const synced = await call<{
    project?: { id: string } | null;
    worktree?: { id: string } | null;
  }>("inbox.sync", { ...scopeFilter(scope), limit: 1 }, signal);
  return {
    project_id: synced.project?.id ?? null,
    worktree_id: synced.worktree?.id ?? null,
    worktreeScoped: true,
  };
}

function threadInScope(
  thread: { project_id: string; worktree_id: string | null },
  expected: ResolvedScopeIds,
) {
  if (!expected.project_id || thread.project_id !== expected.project_id) {
    return false;
  }
  if (expected.worktreeScoped) {
    return (
      Boolean(expected.worktree_id) &&
      thread.worktree_id === expected.worktree_id
    );
  }
  return true;
}

// Checkout-scoped convenience adapter over the shared warm ExecutorClient.
// Delivered work (COMMENTRY_BATCH) still uses deliveries.* directly through Executor.
export async function callCommentry(
  call: ExecutorCall,
  scope: CheckoutScope,
  action: Operation,
  args: Input,
  signal?: AbortSignal,
) {
  if (action === "list") {
    return call(
      "inbox.sync",
      {
        ...scopeFilter(scope),
        after: args.after,
        after_id: args.after_id,
        limit: args.limit,
        include_resolved: args.include_resolved,
      },
      signal,
    );
  }
  if (action !== "read" && (typeof args.key !== "string" || !args.key)) {
    throw new Error("Supply a durable key for this write");
  }
  const agent_runtime = "pi";
  if (action === "create") {
    const target = createTarget(scope);
    if (Array.isArray(args.items)) {
      const items = args.items.map((raw) => {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          throw new Error("Each batch item must be an object");
        }
        const item = raw as Input;
        return {
          item_key: item.item_key,
          title: item.title,
          body: item.body,
          origin_thread_id: item.origin_thread_id,
          captures: item.captures,
          ...target,
        };
      });
      return call(
        "threads.create",
        { key: args.key, agent_runtime, items },
        signal,
      );
    }
    return call(
      "threads.create",
      {
        ...target,
        key: args.key,
        agent_runtime,
        title: args.title,
        body: args.body,
        origin_thread_id: args.origin_thread_id,
        captures: args.captures,
      },
      signal,
    );
  }
  if (typeof args.thread_id !== "string" || !args.thread_id) {
    throw new Error("A thread ID in the current checkout is required");
  }
  if (action === "resolve" && typeof args.resolved !== "boolean") {
    throw new Error("Specify resolved as a boolean");
  }
  const scopeIds = await resolveScopeIds(call, scope, signal);
  if (
    !scopeIds.project_id ||
    (scopeIds.worktreeScoped && !scopeIds.worktree_id)
  ) {
    throw new Error("Thread belongs to another project or worktree");
  }
  const threadInput: Input =
    action === "read" && args.snapshot !== undefined
      ? { thread_id: args.thread_id, snapshot: args.snapshot }
      : { thread_id: args.thread_id };
  const loaded = await call<{
    thread: { id: string; project_id: string; worktree_id: string | null };
  }>("inbox.thread", threadInput, signal);
  if (!threadInScope(loaded.thread, scopeIds)) {
    throw new Error("Thread belongs to another project or worktree");
  }
  if (action === "read") {
    return loaded;
  }
  const thread_id = loaded.thread.id;
  switch (action) {
    case "reply":
      return call(
        "threads.reply",
        {
          thread_id,
          key: args.key,
          agent_runtime,
          body: args.body,
          reply_to_id: args.reply_to_id,
          captures: args.captures,
        },
        signal,
      );
    case "resolve":
      return call(
        "threads.resolve",
        { thread_id, key: args.key, resolved: args.resolved },
        signal,
      );
    case "read_state":
      return call(
        "threads.read_state",
        {
          thread_id,
          key: args.key,
          seen_seq: args.seen_seq,
          unread: args.unread,
        },
        signal,
      );
  }
}
