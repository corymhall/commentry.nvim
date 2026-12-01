import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { ExecutorClient, promptExecutor } from "./executor-client.ts";
import {
  callCommentry,
  checkoutScope,
  executable,
  operations,
  scopeFilter,
} from "./executor.ts";
import { startReceiver } from "./receiver.ts";
import { ThreadCache } from "./thread-cache.ts";
import type { Layout } from "./threads.ts";
import { localThreads, Workspace } from "./workspace.ts";

const briefing =
  "The Commentry tool is available for this checkout. The deployed Commentry skill documents the Commentry API and the protocol for COMMENTRY_BATCH deliveries.";

type Location = {
  project: string;
  directory: string;
  checkout?: {
    repo_key: string;
    worktree_key: string;
    project_id: string;
    worktree_id: string;
  };
};

export default function commentry(pi: ExtensionAPI) {
  let current: ExtensionContext | undefined;
  let location: Location | undefined;
  let receiver: Awaited<ReturnType<typeof startReceiver>> | undefined;
  let briefed = false;
  let layout: Layout = "inbox";
  let reviewLifetime: AbortController | undefined;
  let executorClient: ExecutorClient | undefined;
  let suspendReview: (() => () => void) | undefined;
  let threadData:
    { binding: string; workspace: Workspace; cache: ThreadCache } | undefined;
  const reviewEvents = new EventTarget();
  let tracked = new Set<string>();
  const reviews = new Map<string, ReturnType<typeof localThreads>>();
  const threadEntry = "commentry-pi-thread";

  const activeSessionId = () => current?.sessionManager.getSessionId();

  const submitToPi = (text: string, mode: "queue" | "steer") =>
    pi.sendUserMessage(text, {
      deliverAs: mode === "queue" ? "followUp" : "steer",
      expandPromptTemplates: false,
    });

  function getExecutor(ctx: ExtensionContext) {
    if (!executorClient) {
      executorClient = new ExecutorClient(
        ctx.cwd,
        async (prompt, signal) => {
          const viewSignal = reviewLifetime?.signal;
          const promptSignal = viewSignal
            ? AbortSignal.any([signal, viewSignal])
            : signal;
          const restore = suspendReview?.();
          try {
            return await promptExecutor(current ?? ctx, prompt, promptSignal);
          } finally {
            restore?.();
          }
        },
        executable(),
      );
    }
    return executorClient;
  }

  pi.registerTool({
    name: "commentry",
    label: "Commentry",
    description:
      "Read and write conversations in the current Commentry worktree. Actions: list (inbox.sync), read (inbox.thread with thread_id and optional snapshot), create (single title/body or batch items, with durable key), reply (thread_id/body/key), resolve (thread_id/resolved/key), read_state (thread_id/seen_seq or unread/key). For captures, batch publication, and COMMENTRY_BATCH deliveries, read the Commentry skill and call deliveries.get, deliveries.ack, and deliveries.finish through Executor.",
    defaultActive: false,
    parameters: Type.Object({
      action: Type.Union(
        operations.map((operation) => Type.Literal(operation)),
      ),
      input: Type.Record(Type.String(), Type.Unknown()),
    }),
    async execute(_id, params, signal, _update, ctx) {
      const sessionId = ctx.sessionManager.getSessionId();
      if (!location || !sessionId || activeSessionId() !== sessionId) {
        throw new Error("Commentry is not connected for this session");
      }
      const scope = await checkoutScope(ctx.cwd, location.project, signal);
      if (!location || activeSessionId() !== sessionId) {
        throw new Error("The active Pi session changed");
      }
      const resolvedScope =
        !scope.override?.project_id &&
        location.checkout &&
        location.checkout.repo_key === scope.checkout.repo_key &&
        location.checkout.worktree_key === scope.checkout.worktree_key
          ? {
              ...scope,
              project_id: location.checkout.project_id,
              worktree_id: location.checkout.worktree_id,
            }
          : scope;
      const result = await callCommentry(
        getExecutor(ctx).call,
        resolvedScope,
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
    const previousReceiver = receiver;
    receiver = undefined;
    await previousReceiver?.close();
    if (current !== ctx || !ctx.hasUI) return;
    const notifyWarning = (error: unknown) => {
      ctx.ui.notify(
        `Commentry: ${error instanceof Error ? error.message : String(error)}`,
        "warning",
      );
    };
    try {
      const local = await checkoutScope(ctx.cwd, ctx.cwd);
      // Backend availability must not prevent local delivery to this session.
      if (current !== ctx) return;
      const session = process.env.REX_SESSION;
      const block = process.env.REX_BLOCK;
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
              if (current !== ctx) {
                throw new Error(
                  "The active Pi session changed before submission",
                );
              }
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
          notifyWarning(error);
        }
      }
      const synced = await getExecutor(ctx).call<{
        project?: { id: string } | null;
        worktree?: { id: string } | null;
      }>("inbox.sync", {
        ...scopeFilter(local),
        limit: 1,
      });
      if (current !== ctx) return;
      location = {
        project: local.project,
        directory: local.directory,
        checkout:
          !local.override?.project_id &&
          synced.project?.id &&
          synced.worktree?.id
            ? {
                repo_key: local.checkout.repo_key,
                worktree_key: local.checkout.worktree_key,
                project_id: synced.project.id,
                worktree_id: synced.worktree.id,
              }
            : undefined,
      };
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
      notifyWarning(error);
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
    const executor = executorClient;
    executorClient = undefined;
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
      const scope = await checkoutScope(
        ctx.cwd,
        location?.project ?? ctx.cwd,
        lifetime.signal,
      );
      if (lifetime.signal.aborted) return;
      const { showThreads } = await import("./threads.ts");
      if (lifetime.signal.aborted) return;
      const executor = getExecutor(ctx);
      const binding = JSON.stringify([
        scope.override?.project_id ?? scope.checkout.repo_key,
        scope.override?.project_id
          ? (scope.override.worktree_id ?? null)
          : scope.checkout.worktree_key,
      ]);
      if (threadData?.binding !== binding) {
        threadData = {
          binding,
          workspace: new Workspace(scope, session, executor.call),
          cache: new ThreadCache(),
        };
      }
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
          context: ctx,
          local: review,
          track(id) {
            if (current?.sessionManager.getSessionId() === session) {
              pi.appendEntry(threadEntry, id);
            }
          },
          reportOutsideView(message, failed) {
            if (current?.sessionManager.getSessionId() === session) {
              current.ui.notify(message, failed ? "error" : "info");
            }
          },
          submit(prompt, mode) {
            if (current?.sessionManager.getSessionId() !== session) {
              throw new Error(
                "The active Pi session changed before submission",
              );
            }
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
      if (!lifetime.signal.aborted) {
        ctx.ui.notify(
          error instanceof Error ? error.message : String(error),
          "error",
        );
      }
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
      const subcommand = args.trim();
      if (subcommand === "close") {
        reviewLifetime?.abort();
        reviewLifetime = undefined;
        suspendReview = undefined;
        return;
      }
      if (subcommand && subcommand !== "inbox" && subcommand !== "cards") {
        ctx.ui.notify("Use /threads [inbox|cards|close]", "warning");
        return;
      }
      const view =
        subcommand === "inbox" || subcommand === "cards" ? subcommand : layout;
      if (reviewLifetime && layout === view) return;
      reviewLifetime?.abort();
      suspendReview = undefined;
      layout = view;
      reviewLifetime = new AbortController();
      // Pi waits for slash commands before processing the next Main submission.
      void runReview(ctx, view, reviewLifetime);
    },
  });
}
