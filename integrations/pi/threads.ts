import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
  Editor,
  type OverlayHandle,
  type TUI,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { CardsView } from "./cards-view.ts";
import { ThreadsController } from "./controller.ts";
import { InboxView } from "./inbox-view.ts";
import type { ThreadCache } from "./thread-cache.ts";
import type {
  LocalThreads,
  Message,
  Mode,
  Thread,
  Workspace,
} from "./workspace.ts";

export type Layout = "inbox" | "cards";
export const NEW_THREAD_ID = "new-thread";

export type Dependencies = {
  workspace: Workspace;
  cache: ThreadCache;
  events: EventTarget;
  local: LocalThreads;
  context: ExtensionContext;
  track: (id: string) => void;
  reportOutsideView: (message: string, failed: boolean) => void;
  submit: (prompt: string, mode: Mode) => unknown;
};

export type ViewHost = {
  readonly showHistory: boolean;
  readonly isCompact?: boolean;
  readonly isCompactDetail?: boolean;
  readonly hasDetail?: boolean;
  readonly isExpanded?: boolean;
  setCompactDetail?(open: boolean): void;
  canDock?(): boolean;
  openDetail?(): void;
  closeDetail?(): void;
  zoom?(expanded: boolean): void;
  onDispose?(): void;
};

export function stripControlChars(value: string) {
  return value.replace(
    /[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,
    "",
  );
}

export function oneLine(value: string) {
  return stripControlChars(value).replace(/\s+/g, " ");
}

export function padToWidth(value: string, width: number) {
  return truncateToWidth(value, Math.max(0, width), "…", true);
}

export function frame(
  theme: Theme,
  rows: string[],
  width: number,
  height: number,
) {
  if (width < 4 || height < 3) {
    return [];
  }
  const verticalBorder = theme.fg("border", "│");
  const horizontalBorder = "─".repeat(width - 2);
  const innerLines = Array.from(
    { length: height - 2 },
    (_, rowIndex) =>
      `${verticalBorder}${padToWidth(rows[rowIndex] ?? "", width - 2)}${verticalBorder}`,
  );
  return [
    theme.fg("border", `╭${horizontalBorder}╮`),
    ...innerLines,
    theme.fg("border", `╰${horizontalBorder}╯`),
  ];
}

export function authorLabel(message: Message) {
  if (message.author_kind === "agent") {
    return oneLine(message.author_label || "Agent");
  }
  return "You";
}

export function shortcuts(
  theme: Theme,
  actions: readonly (readonly [string, string])[],
  width: number,
  maxLines = 2,
) {
  const lines: string[] = [];
  let row = " ";
  for (const [key, label] of actions) {
    const formattedAction = `${theme.fg("accent", key)} ${theme.fg("muted", label)}`;
    const separator = row === " " ? "" : "   ";
    if (
      visibleWidth(row + separator + formattedAction) > width &&
      row !== " "
    ) {
      lines.push(row);
      if (lines.length >= maxLines) {
        return lines;
      }
      row = ` ${formattedAction}`;
    } else {
      row += separator + formattedAction;
    }
  }
  if (row !== " ") {
    lines.push(row);
  }
  return lines;
}

const BASE_HELP_SHORTCUTS: readonly [string, string][] = [
  ["↑↓", "Select thread"],
  ["PgUp/PgDn", "Scroll"],
  ["n", "New thread"],
  ["r", "Reply / resume draft"],
  ["s", "Send / resend selected"],
  ["S", "Send all ready"],
  ["t", "Steer"],
  ["d", "Deliver queued / resend"],
  ["p", "Change scope"],
  ["f", "Refresh"],
  ["m", "Mark whole thread read"],
  ["x", "Resolve / reopen"],
];

export function helpKeys(includeCardsShortcuts: boolean): [string, string][] {
  const keys: [string, string][] = [...BASE_HELP_SHORTCUTS];
  if (includeCardsShortcuts) {
    keys.push(["z", "Zoom"]);
  }
  keys.push(["? / Esc", "Close keys"]);
  return keys;
}

export function createEditor(tui: TUI, theme: Theme) {
  const color =
    (token: "accent" | "text" | "muted" | "dim" | "warning") =>
    (text: string) =>
      theme.fg(token, text);
  return new Editor(tui, {
    borderColor: color("accent"),
    selectList: {
      selectedPrefix: color("accent"),
      selectedText: color("text"),
      description: color("muted"),
      scrollInfo: color("dim"),
      noMatch: color("warning"),
    },
  });
}

export async function persistDraft(
  workspace: Workspace,
  threads: Thread[],
  targetId: string,
  draft: { text: string; key: string },
  onEmptyNewThread: () => void,
) {
  if (targetId === NEW_THREAD_ID) {
    const [title, ...rest] = draft.text.trim().split("\n");
    const body = rest.join("\n").trim();
    if (!body) {
      onEmptyNewThread();
      throw new Error("Enter a title, then the comment on the next line.");
    }
    const created = await workspace.create(title!, body, draft.key);
    return { threadId: created.id, resolved: false };
  }
  const thread = threads.find((candidate) => candidate.id === targetId);
  if (!thread) {
    throw new Error("The thread is no longer in this project view.");
  }
  if (thread.status === "draft") {
    throw new Error("Edit this saved draft in Neovim before replying in Pi.");
  }
  await workspace.reply(thread, draft.text.trim(), draft.key);
  return { threadId: targetId, resolved: thread.status === "resolved" };
}

export async function showThreads(
  dependencies: Dependencies,
  layout: Layout,
  lifetime: AbortSignal,
  registerSuspension: (suspend: () => () => void) => void,
) {
  if (lifetime.aborted) {
    return;
  }
  let suspendView: ((overlay: OverlayHandle) => () => void) | undefined;
  await dependencies.context.ui.custom<void>(
    (tui, theme, _keys, done) => {
      const controller = new ThreadsController(
        tui,
        theme,
        layout,
        dependencies,
        done,
        lifetime,
      );
      const view =
        layout === "inbox"
          ? new InboxView(controller)
          : new CardsView(controller);
      suspendView = (overlay) => view.suspend(overlay);
      return view;
    },
    {
      overlay: true,
      onHandle: (handle) => {
        registerSuspension(() => {
          if (suspendView) {
            return suspendView(handle);
          }
          return () => {};
        });
      },
      overlayOptions:
        layout === "inbox"
          ? { width: "100%", anchor: "top-left" }
          : { width: 42, anchor: "top-right", nonCapturing: true },
    },
  );
}
