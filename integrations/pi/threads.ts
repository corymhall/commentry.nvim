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
export const NEW = "new-thread";

export type Dependencies = {
  workspace: Workspace;
  cache: ThreadCache;
  events: EventTarget;
  local: LocalThreads;
  ctx: ExtensionContext;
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

export function safe(value: string) {
  return value.replace(
    /[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,
    "",
  );
}

export function oneLine(value: string) {
  return safe(value).replace(/\s+/g, " ");
}

export function pad(value: string, width: number) {
  return truncateToWidth(value, Math.max(0, width), "…", true);
}

export function frame(
  theme: Theme,
  rows: string[],
  width: number,
  height: number,
) {
  if (width < 4 || height < 3) return [];
  const wall = theme.fg("border", "│");
  const bar = "─".repeat(width - 2);
  return [
    theme.fg("border", `╭${bar}╮`),
    ...Array.from(
      { length: height - 2 },
      (_, i) => `${wall}${pad(rows[i] ?? "", width - 2)}${wall}`,
    ),
    theme.fg("border", `╰${bar}╯`),
  ];
}

export function authorLabel(message: Message) {
  return message.author_kind === "agent"
    ? oneLine(message.author_label || "Agent")
    : "You";
}

export function shortcuts(
  theme: Theme,
  actions: readonly (readonly [string, string])[],
  width: number,
  limit = 2,
) {
  const lines: string[] = [];
  let row = " ";
  for (const [key, label] of actions) {
    const act = `${theme.fg("accent", key)} ${theme.fg("muted", label)}`;
    const sep = row === " " ? "" : "   ";
    if (visibleWidth(row + sep + act) > width && row !== " ") {
      lines.push(row);
      if (lines.length >= limit) return lines;
      row = ` ${act}`;
    } else {
      row += sep + act;
    }
  }
  if (row !== " ") lines.push(row);
  return lines;
}

const HELP_PAIRS =
  "↑↓:Select thread|PgUp/PgDn:Scroll|n:New thread|r:Reply / resume draft|s:Send selected|S:Send all ready|t:Steer|d:Deliver queued|p:Change scope|f:Refresh|m:Mark whole thread read|x:Resolve / reopen";

export function helpKeys(cards: boolean): [string, string][] {
  const base = HELP_PAIRS.split("|").map(
    (pair) => pair.split(":") as [string, string],
  );
  return [
    ...base,
    ...(cards ? [["z", "Zoom"] as [string, string]] : []),
    ["? / Esc", "Close keys"],
  ];
}

export function createEditor(tui: TUI, theme: Theme) {
  const fg =
    (k: "accent" | "text" | "muted" | "dim" | "warning") => (s: string) =>
      theme.fg(k, s);
  return new Editor(tui, {
    borderColor: fg("accent"),
    selectList: {
      selectedPrefix: fg("accent"),
      selectedText: fg("text"),
      description: fg("muted"),
      scrollInfo: fg("dim"),
      noMatch: fg("warning"),
    },
  });
}

export async function persistDraft(
  workspace: Workspace,
  all: Thread[],
  id: string,
  draft: { text: string; key: string },
  onEmptyNew: () => void,
) {
  if (id === NEW) {
    const [title, ...rest] = draft.text.trim().split("\n");
    const body = rest.join("\n").trim();
    if (!body) {
      onEmptyNew();
      throw new Error("Enter a title, then the comment on the next line.");
    }
    const created = await workspace.create(title!, body, draft.key);
    return { threadId: created.id, resolved: false };
  }
  const thread = all.find((x) => x.id === id);
  if (!thread) throw new Error("The thread is no longer in this project view.");
  if (thread.status === "draft") {
    throw new Error("Edit this saved draft in Neovim before replying in Pi.");
  }
  await workspace.reply(thread, draft.text.trim(), draft.key);
  return { threadId: id, resolved: thread.status === "resolved" };
}

export async function showThreads(
  dep: Dependencies,
  layout: Layout,
  lifetime: AbortSignal,
  registerSuspension: (suspend: () => () => void) => void,
) {
  if (lifetime.aborted) return;
  let suspendView: ((overlay: OverlayHandle) => () => void) | undefined;
  await dep.ctx.ui.custom<void>(
    (tui, theme, _keys, done) => {
      const controller = new ThreadsController(
        tui,
        theme,
        layout,
        dep,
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
      onHandle: (handle) =>
        registerSuspension(() => suspendView?.(handle) ?? (() => {})),
      overlayOptions:
        layout === "inbox"
          ? { width: "100%", anchor: "top-left" }
          : { width: 42, anchor: "top-right", nonCapturing: true },
    },
  );
}
