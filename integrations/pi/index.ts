import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { startReceiver } from "./receiver.ts";
import {
  ExecutorClient,
  type ExecutorAnswer,
  type ExecutorPrompt,
} from "./executor-client.ts";
import type { Layout } from "./threads.ts";
import { ThreadCache } from "./thread-cache.ts";
import { localThreads, Workspace } from "./workspace.ts";
import {
  callCommentry,
  callExecutor,
  operations,
  runJSON,
  type CheckoutScope,
} from "./executor.ts";

const briefing =
  "Commentry is the default project inbox. Use commentry for decisions only the user can make and substantial finished-work handoffs, then continue independent work. Read the Commentry skill before publishing review topics. Answer delivered requests in their original thread with finish, not only terminal chat. Fetch requests even when a preview is sufficient. Use the deployed Commentry skill and a durable write key. Keep captures, human read state and resolution unchanged. Plannotator is opt-in; do not duplicate reports into both inboxes.";

function executable() {
  const installed = join(homedir(), ".local/bin/commentry");
  return (
    process.env.COMMENTRY_EXECUTABLE ??
    (existsSync(installed) ? installed : "commentry")
  );
}

async function runLocal<T>(cwd: string, args: string[]) {
  const { reply, failure } = await runJSON(executable(), args, cwd);
  const response = reply as { ok?: boolean; result?: T; error?: string } | null;
  if (failure || !response?.ok) {
    throw new Error(
      response?.error || failure || "Local Commentry command failed",
    );
  }
  return response.result as T;
}

async function checkoutScope(cwd: string, project: string, provision = false) {
  const scope = await runLocal<CheckoutScope>(cwd, [
    "scope",
    "--project",
    project,
    ...(provision ? ["--provision"] : []),
  ]);
  return {
    ...scope,
    worktree_id: scope.worktree_id ?? scope.checkout?.worktree_key,
  };
}

async function promptExecutor(
  ctx: ExtensionContext,
  prompt: ExecutorPrompt,
  signal: AbortSignal,
): Promise<ExecutorAnswer> {
  if (signal.aborted) return { action: "cancel" };
  if (prompt.approvalUrl) {
    const resume = await ctx.ui.confirm(
      "Executor browser review",
      `${prompt.message}\n${prompt.approvalUrl}\nContinue after responding in the browser.`,
      { signal },
    );
    return { action: resume ? "accept" : "cancel" };
  }
  if (prompt.kind === "approval") {
    const choice = await ctx.ui.select(prompt.message, ["Decline", "Approve"], {
      signal,
      blockedKind: "permission",
    });
    return {
      action:
        choice === "Approve"
          ? "accept"
          : choice === "Decline"
            ? "decline"
            : "cancel",
    };
  }
  const fields = prompt.fields.length ? ` (${prompt.fields.join(", ")})` : "";
  for (;;) {
    const text = await ctx.ui.input(
      `${prompt.message}\nEnter a JSON object${fields}:`,
      "{}",
      { signal },
    );
    if (text === undefined) return { action: "cancel" };
    try {
      const content = JSON.parse(text) as ExecutorAnswer["content"];
      if (
        content &&
        typeof content === "object" &&
        !Array.isArray(content) &&
        Object.values(content).every(
          (value) =>
            ["string", "number", "boolean"].includes(typeof value) ||
            (Array.isArray(value) &&
              value.every((item) => typeof item === "string")),
        )
      )
        return { action: "accept", content };
    } catch {
      /* The prompt accepts JSON only. */
    }
    ctx.ui.notify(
      "Enter a JSON object with scalar values or lists of strings.",
      "warning",
    );
  }
}

type Location = { project: string; directory: string };

export default function commentry(pi: ExtensionAPI) {
  let current: ExtensionContext | undefined;
  let location: Location | undefined;
  let receiver: Awaited<ReturnType<typeof startReceiver>> | undefined;
  let briefed = false;
  let layout: Layout = "inbox";
  let reviewLifetime: AbortController | undefined;
  let threadsExecutor: ExecutorClient | undefined;
  let suspendReview: (() => () => void) | undefined;
  let threadData:
    { binding: string; workspace: Workspace; cache: ThreadCache } | undefined;
  const reviewEvents = new EventTarget();
  let tracked = new Set<string>();
  const reviews = new Map<string, ReturnType<typeof localThreads>>();
  const threadEntry = "commentry-pi-thread";
  const submitToPi = (text: string, mode: "queue" | "steer") =>
    pi.sendUserMessage(text, {
      deliverAs: mode === "queue" ? "followUp" : "steer",
      expandPromptTemplates: false,
    });

  pi.registerTool({
    name: "commentry",
    label: "Commentry",
    description:
      "Use the current Commentry worktree inbox for decisions, handoffs and replies. List accepts after_id and limit; read accepts thread_id and paged message history; pass history.snapshot and history.cursor as snapshot and after for the next page. Create uses title/body/key; reply uses thread_id/body/key. Use a durable key for writes. For publication and evidence, read the Commentry skill. For delivered requests always use the supplied workspace and attempt through Executor, including fetch, acknowledgement and finish.",
    defaultActive: false,
    parameters: Type.Object({
      action: Type.Union(operations.map((value) => Type.Literal(value))),
      input: Type.Record(Type.String(), Type.Unknown()),
    }),
    async execute(_id, params, signal, _update, ctx) {
      if (
        !location ||
        current?.sessionManager.getSessionId() !==
          ctx.sessionManager.getSessionId()
      ) {
        throw new Error("Commentry is not connected for this session");
      }
      const scope = await checkoutScope(
        ctx.cwd,
        location.project,
        ["create", "publish"].includes(params.action),
      );
      if (current !== ctx) throw new Error("The active Pi session changed");
      const result = await callCommentry(
        ctx.cwd,
        scope,
        params.action,
        params.input,
        signal,
      );
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        details: {},
      };
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    current = ctx;
    location = undefined;
    briefed = false;
    reviews.clear();
    tracked = new Set(
      ctx.sessionManager
        .getEntries()
        .flatMap((entry) =>
          entry.type === "custom" &&
          entry.customType === threadEntry &&
          typeof entry.data === "string"
            ? [entry.data]
            : [],
        ),
    );
    if (!ctx.hasUI) return; // A one-shot run cannot receive later notifications.
    const warn = (error: unknown) =>
      ctx.ui.notify(
        `Commentry: ${error instanceof Error ? error.message : String(error)}`,
        "warning",
      );
    try {
      const local = await runLocal<Location>(ctx.cwd, [
        "context",
        "--project",
        ctx.cwd,
      ]);
      // Backend availability must not prevent local delivery to this session.
      if (current !== ctx) return;
      const session = process.env.REX_SESSION,
        block = process.env.REX_BLOCK;
      if (session && block) {
        try {
          const opened = await startReceiver(
            {
              target: `${session}/${block}/${process.pid}`,
              session: ctx.sessionManager.getSessionId(),
              project: local.project,
              directory: local.directory,
            },
            (text, mode) => {
              if (current !== ctx)
                throw new Error(
                  "The active Pi session changed before submission",
                );
              submitToPi(text, mode);
            },
          );
          if (current !== ctx) {
            await opened.close();
            return;
          }
          receiver = opened;
          ctx.ui.setStatus("commentry", "Commentry: native");
        } catch (error) {
          if (current !== ctx) return;
          warn(error);
        }
      }
      await callExecutor(ctx.cwd, "v2.workspaces.list", { limit: 1 });
      if (current !== ctx) return;
      location = local;
      pi.setActiveTools([...new Set([...pi.getActiveTools(), "commentry"])]);
      ctx.ui.setStatus(
        "commentry",
        receiver ? "Commentry: native" : "Commentry: tools only",
      );
    } catch (error) {
      if (current !== ctx) return;
      ctx.ui.setStatus(
        "commentry",
        receiver ? "Commentry: native" : "Commentry: disconnected",
      );
      warn(error);
    }
  });
  pi.on("before_agent_start", () => {
    if (!location || briefed) return;
    briefed = true;
    return {
      message: {
        customType: "commentry-briefing",
        content: briefing,
        display: false,
      },
    };
  });
  pi.on("agent_settled", () => {
    reviewEvents.dispatchEvent(new Event("settled"));
  });
  pi.on("session_shutdown", async () => {
    current = undefined;
    location = undefined;
    reviewLifetime?.abort();
    reviewLifetime = undefined;
    suspendReview = undefined;
    const executor = threadsExecutor;
    threadsExecutor = undefined;
    threadData = undefined;
    const opened = receiver;
    receiver = undefined;
    await Promise.all([executor?.close(), opened?.close()]);
  });

  async function runReview(
    ctx: ExtensionContext,
    view: Layout,
    lifetime: AbortController,
  ) {
    try {
      const session = ctx.sessionManager.getSessionId();
      const project =
        location?.project ??
        (await runLocal<Location>(ctx.cwd, ["context", "--project", ctx.cwd]))
          .project;
      if (lifetime.signal.aborted) return;
      const resolved = await checkoutScope(ctx.cwd, project);
      const { workspace, project_id } = resolved;
      if (!workspace || !project_id)
        throw new Error(
          "No threads saved yet. Create a thread with the commentry tool or Neovim first.",
        );
      const scope = { ...resolved, workspace, project_id };
      const { showThreads } = await import("./threads.ts");
      if (lifetime.signal.aborted) return;
      const executor = (threadsExecutor ??= new ExecutorClient(
        ctx.cwd,
        async (prompt, signal) => {
          const viewSignal = reviewLifetime?.signal;
          const promptSignal = viewSignal
            ? AbortSignal.any([signal, viewSignal])
            : signal;
          const restore = suspendReview?.();
          try {
            return await promptExecutor(ctx, prompt, promptSignal);
          } finally {
            restore?.();
          }
        },
        executable(),
      ));
      const binding = JSON.stringify([
        scope.workspace,
        scope.project_id,
        scope.worktree_id,
        scope.identity,
      ]);
      if (threadData?.binding !== binding)
        threadData = {
          binding,
          workspace: new Workspace(scope, session, executor.call),
          cache: new ThreadCache(),
        };
      const review = reviews.get(binding) ?? {
        ...localThreads(tracked),
        tracked,
      };
      reviews.set(binding, review);
      await showThreads(
        {
          workspace: threadData.workspace,
          cache: threadData.cache,
          events: reviewEvents,
          ctx,
          local: review,
          track(id) {
            if (current?.sessionManager.getSessionId() === session)
              pi.appendEntry(threadEntry, id);
          },
          reportOutsideView(message, failed) {
            if (current?.sessionManager.getSessionId() === session)
              current.ui.notify(message, failed ? "error" : "info");
          },
          submit(prompt, mode) {
            if (current?.sessionManager.getSessionId() !== session)
              throw new Error(
                "The active Pi session changed before submission",
              );
            return submitToPi(prompt, mode);
          },
        },
        view,
        lifetime.signal,
        (suspend) => {
          if (reviewLifetime === lifetime) suspendReview = suspend;
        },
      );
    } catch (error) {
      if (!lifetime.signal.aborted)
        ctx.ui.notify(
          error instanceof Error ? error.message : String(error),
          "error",
        );
    } finally {
      if (reviewLifetime === lifetime) {
        suspendReview = undefined;
        reviewLifetime = undefined;
      }
    }
  }

  pi.registerCommand("threads", {
    description:
      "Show or close Commentry threads: /threads [inbox|cards|close]",
    async handler(args, ctx) {
      if (ctx.mode !== "tui") return;
      const requested = args.trim();
      if (requested === "close") {
        reviewLifetime?.abort();
        reviewLifetime = undefined;
        suspendReview = undefined;
        return;
      }
      if (requested && requested !== "inbox" && requested !== "cards") {
        ctx.ui.notify("Use /threads [inbox|cards|close]", "warning");
        return;
      }
      const view =
        requested === "inbox" || requested === "cards" ? requested : layout;
      if (reviewLifetime && layout === view) return;
      reviewLifetime?.abort();
      suspendReview = undefined;
      layout = view;
      reviewLifetime = new AbortController();
      // Pi waits for slash commands before processing the next Main submission.
      void runReview(ctx, view, reviewLifetime);
    },
  });
  pi.registerCommand("commentry", {
    description: "Open the current project's Commentry inbox in Neovim",
    handler: async (_args, ctx) => {
      try {
        if (!location)
          throw new Error(
            "Connect to Executor with executor login --host ORIGIN, then reload this Pi session",
          );
        await runLocal(ctx.cwd, [
          "--directory",
          location.directory,
          "rex",
          "inbox",
          "--project",
          location.project,
        ]);
      } catch (error) {
        ctx.ui.notify(String(error), "error");
      }
    },
  });
}
