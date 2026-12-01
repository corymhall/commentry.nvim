import { getMarkdownTheme, type Theme } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Markdown,
  type OverlayHandle,
} from "@earendil-works/pi-tui";
import type { ThreadsController } from "./controller.ts";
import { isWorktreeScoped } from "./executor.ts";
import {
  authorLabel,
  frame,
  helpKeys,
  NEW_THREAD_ID,
  oneLine,
  padToWidth,
  shortcuts,
  stripControlChars,
  type ViewHost,
} from "./threads.ts";
import { ready, type Thread, type ThreadHistory } from "./workspace.ts";

export function threadPreview(controller: ThreadsController, thread: Thread) {
  const history = controller.dependencies.cache.history(thread.id);
  const lastMessage =
    history && history.content >= thread.content_seq
      ? history.messages.at(-1)
      : undefined;
  if (!lastMessage) {
    return "";
  }
  return `${authorLabel(lastMessage)}: ${oneLine(lastMessage.body).trim()}`;
}

type BadgeColor = "muted" | "accent" | "warning" | "success";

const DELIVERY_STATE_BADGES = {
  working: ["Working", "accent"],
  sent: ["Sent", "accent"],
  queued: ["Queued", "muted"],
} as const;

function primaryBadge(
  controller: ThreadsController,
  thread: Thread,
): readonly [string, BadgeColor] {
  if (thread.delivery) {
    return DELIVERY_STATE_BADGES[thread.delivery.state];
  }
  if (controller.local.drafts.has(thread.id)) {
    return ["Draft", "warning"];
  }
  if (thread.status === "resolved") {
    return ["Resolved", "muted"];
  }
  if (thread.status === "draft") {
    return ["Saved draft", "warning"];
  }
  if (ready(thread)) {
    return ["Ready to send", "success"];
  }
  return ["Open", "muted"];
}

export function badges(controller: ThreadsController, thread: Thread) {
  const [label, color] = primaryBadge(controller, thread);
  const parts = [controller.theme.fg(color, label)];
  if (thread.unread) {
    parts.push(controller.theme.fg("accent", "● Unread"));
  }
  if (thread.status === "resolved" && label !== "Resolved") {
    parts.push(controller.theme.fg("muted", "Resolved"));
  }
  if (controller.local.drafts.has(thread.id) && label !== "Draft") {
    parts.push(controller.theme.fg("warning", "Draft"));
  }
  return parts.join(controller.theme.fg("dim", " · "));
}

export function countsSummary(controller: ThreadsController) {
  const unreadCount = controller.visible.filter(
    (thread) => thread.unread,
  ).length;
  const separator = controller.theme.fg("dim", " · ");
  return `${unreadCount} unread${separator}${controller.eligible.length} ready`;
}

export function scopeLabel(controller: ThreadsController) {
  if (!controller.local.project) {
    return "This session";
  }
  if (isWorktreeScoped(controller.dependencies.workspace.scope)) {
    return "This worktree";
  }
  return "Project";
}

export function statusText(controller: ThreadsController) {
  if (controller.warning) {
    return controller.message;
  }
  return (
    controller.catalogError || controller.historyError || controller.message
  );
}

const COMPACT_MENU_SHORTCUTS: readonly [string, string][] = [
  ["↑↓", "Select"],
  ["Enter", "Open"],
  ["n", "New"],
  ["p", "Scope"],
  ["?", "Keys"],
  ["Esc", "Close"],
];

export class ChatRenderer {
  private timeline?: { width: number; history: ThreadHistory; rows: string[] };

  invalidate() {
    this.timeline = undefined;
  }

  private renderMessages(
    theme: Theme,
    history: ThreadHistory,
    width: number,
  ): string[] {
    if (this.timeline?.history === history && this.timeline.width === width) {
      return this.timeline.rows;
    }
    const markdownTheme = getMarkdownTheme();
    const rows = history.messages.flatMap((message) => {
      const authorColor = message.author_kind === "agent" ? "accent" : "text";
      const author = theme.bold(theme.fg(authorColor, authorLabel(message)));
      const timestamp = new Date(message.created_at);
      const formattedTime = Number.isFinite(timestamp.getTime())
        ? `  ${timestamp.toISOString().slice(0, 16).replace("T", " ")} UTC`
        : "";
      const bodyLines = new Markdown(
        stripControlChars(message.body),
        0,
        0,
        markdownTheme,
      ).render(width - 4);
      return [
        ` ${author}${theme.fg("muted", formattedTime)}`,
        ...bodyLines.map((line) => `  ${theme.fg("border", "│")} ${line}`),
        "",
      ];
    });
    this.timeline = { history, width, rows };
    return rows;
  }

  render(
    controller: ThreadsController,
    width: number,
    height: number,
    isCompact: boolean,
  ): string[] {
    if (width < 16 || height < 5) {
      return [" Opening…"];
    }
    const theme = controller.theme;
    const selectedThread = controller.selected;
    const editingThreadId = controller.editingThreadId;
    const isCreatingNew = editingThreadId === NEW_THREAD_ID;

    let title = "No selected thread";
    if (isCreatingNew) {
      title = "New thread · title on first line";
    } else if (selectedThread) {
      title = oneLine(selectedThread.title);
    }

    const headerLines = [theme.bold(theme.fg("accent", ` ${title}`))];
    if (selectedThread && !isCreatingNew) {
      headerLines.push(` ${badges(controller, selectedThread)}`);
    }
    headerLines.push(theme.fg("border", "─".repeat(width)));

    let messageLines: string[] = [];
    const history = controller.history;
    if (selectedThread && !isCreatingNew && history?.id === selectedThread.id) {
      if (history.content < selectedThread.content_seq) {
        headerLines.push(theme.fg("muted", " Refreshing conversation…"));
      }
      const renderedRows = this.renderMessages(theme, history, width);
      messageLines = renderedRows.length ? renderedRows : [" No messages yet."];
    } else if (selectedThread && !isCreatingNew) {
      messageLines = [theme.fg("muted", " Loading conversation…")];
    } else if (!isCreatingNew) {
      messageLines = [
        theme.fg("muted", " Select a thread or start a new one."),
      ];
    }

    const draftKey =
      isCreatingNew || !selectedThread ? NEW_THREAD_ID : selectedThread.id;
    const draft = controller.local.drafts.get(draftKey);

    const actions: [string, string][] = [];
    if (selectedThread && selectedThread.status !== "draft") {
      actions.push(["r", draft ? "Resume draft" : "Reply"]);
    }
    actions.push(["n", "New"]);
    if (selectedThread && controller.eligible.includes(selectedThread)) {
      actions.push(["s", "Send"]);
    } else if (selectedThread && controller.canResendSelected) {
      actions.push(["s", "Resend"]);
    }
    if (selectedThread?.delivery?.state === "queued") {
      actions.push(["d", "Deliver queued"]);
    }
    if (selectedThread?.unread) {
      actions.push(["m", "Mark read"]);
    }
    actions.push(["?", "Keys"], ["Esc", isCompact ? "Back to list" : "Back"]);

    const footerLines = editingThreadId
      ? [
          theme.fg("muted", " Enter save · Shift+Enter newline · Esc keep"),
          ...controller.editor
            .render(width - 2)
            .slice(1, -1)
            .slice(-4)
            .map((line) => ` ${line}`),
        ]
      : [
          ...(draft
            ? [theme.fg("warning", ` Draft: ${oneLine(draft.text)}`)]
            : []),
          ...shortcuts(theme, actions, width, 3),
        ];

    if (controller.help && !editingThreadId) {
      messageLines = [
        " Keyboard shortcuts",
        "",
        ...shortcuts(
          theme,
          helpKeys(controller.layout === "cards"),
          width,
          Infinity,
        ),
      ];
    }

    const statusMessage = statusText(controller);
    if (statusMessage) {
      const hasError =
        controller.warning ||
        Boolean(controller.catalogError || controller.historyError);
      footerLines.push(
        theme.fg(hasError ? "warning" : "muted", ` ${statusMessage}`),
      );
    }

    const availableHeight = Math.max(
      0,
      height - headerLines.length - footerLines.length,
    );
    const scrollOffset =
      selectedThread && !controller.help
        ? Math.min(
            controller.local.offsets.get(selectedThread.id) ?? 0,
            Math.max(0, messageLines.length - availableHeight),
          )
        : 0;
    const sliceEnd =
      controller.help && !editingThreadId
        ? Math.min(availableHeight, messageLines.length)
        : messageLines.length - scrollOffset;

    return [
      ...headerLines,
      ...messageLines.slice(Math.max(0, sliceEnd - availableHeight), sliceEnd),
      ...Array<string>(Math.max(0, availableHeight - sliceEnd)).fill(""),
      ...footerLines,
    ];
  }
}

export class InboxView implements Component, ViewHost {
  private focusedHere = false;
  private compactDetail = false;
  private readonly chat = new ChatRenderer();
  readonly showHistory = true;

  constructor(private readonly controller: ThreadsController) {
    controller.attach(this);
  }

  get focused() {
    return this.focusedHere;
  }

  set focused(isFocused: boolean) {
    this.focusedHere = isFocused;
    this.controller.editor.focused =
      isFocused && Boolean(this.controller.editingThreadId);
  }

  get isCompact() {
    return this.controller.tui.terminal.columns < 76;
  }

  get isCompactDetail() {
    return this.compactDetail;
  }

  setCompactDetail(open: boolean) {
    this.compactDetail = open;
  }

  invalidate() {
    this.chat.invalidate();
    this.controller.editor.invalidate();
  }

  handleInput = (data: string) => {
    this.controller.handleInput(data);
  };

  private catalogRows(height: number, width: number): string[] {
    const threads = this.controller.visible;
    if (!threads.length) {
      let emptyText = " Loading threads…";
      if (this.controller.catalogError) {
        emptyText = " Could not load threads · f Retry";
      } else if (this.controller.dependencies.cache.catalog) {
        emptyText = " No threads in this scope";
      }
      return [this.controller.theme.fg("muted", emptyText)];
    }

    const selectedIndex = Math.max(
      0,
      threads.findIndex(
        (thread) => thread.id === this.controller.local.selected,
      ),
    );
    const visibleCount = Math.max(1, Math.floor(height / 2));
    const startIndex = Math.min(
      Math.max(0, selectedIndex - visibleCount + 1),
      Math.max(0, threads.length - visibleCount),
    );

    return threads
      .slice(startIndex, startIndex + visibleCount)
      .flatMap((thread) => {
        const isSelected = thread.id === this.controller.local.selected;
        const prefix = isSelected ? " › " : "   ";
        const titleLine = padToWidth(
          `${prefix}${oneLine(thread.title)}`,
          width,
        );
        return [
          isSelected
            ? this.controller.theme.style(titleLine, {
                fg: "accent",
                bg: "selectedBg",
                bold: true,
              })
            : titleLine,
          `   ${badges(this.controller, thread)}`,
        ];
      });
  }

  render(width: number): string[] {
    const theme = this.controller.theme;
    const terminalRows = this.controller.tui.terminal.rows;
    const innerWidth = width - 2;
    if (innerWidth < 28 || terminalRows < 12) {
      return frame(
        theme,
        [" Enlarge terminal for Commentry. Esc closes."],
        width,
        terminalRows,
      );
    }

    const headerLines = [
      theme.bold(theme.fg("accent", " Commentry Inbox")) +
        theme.fg("muted", `  /  ${scopeLabel(this.controller)}`),
      ` ${countsSummary(this.controller)}`,
      theme.fg("border", "─".repeat(innerWidth)),
    ];
    const bodyHeight = terminalRows - headerLines.length - 2;

    if (this.isCompact) {
      const menuLines = shortcuts(theme, COMPACT_MENU_SHORTCUTS, innerWidth, 3);
      const hasError =
        this.controller.warning || Boolean(this.controller.catalogError);
      const statusMessage = statusText(this.controller);
      const footerLines = statusMessage
        ? [
            theme.fg(hasError ? "warning" : "muted", ` ${statusMessage}`),
            ...menuLines,
          ]
        : menuLines;
      const availableHeight = Math.max(0, bodyHeight - footerLines.length);
      const rows = this.controller.help
        ? [
            " Keyboard shortcuts",
            "",
            ...shortcuts(theme, helpKeys(false), innerWidth, Infinity),
          ].slice(0, availableHeight)
        : this.catalogRows(availableHeight, innerWidth);
      const bodyLines =
        this.controller.editingThreadId || this.compactDetail
          ? this.chat.render(this.controller, innerWidth, bodyHeight, true)
          : [
              ...rows,
              ...Array<string>(Math.max(0, availableHeight - rows.length)).fill(
                "",
              ),
              ...footerLines,
            ];
      return frame(theme, [...headerLines, ...bodyLines], width, terminalRows);
    }

    const sidebarWidth = Math.max(
      23,
      Math.min(37, Math.floor(innerWidth * 0.3)),
    );
    const sidebarLines = [
      theme.bold(
        theme.fg("muted", ` Threads (${this.controller.visible.length})`),
      ),
      ...this.catalogRows(bodyHeight - 2, sidebarWidth),
      " p  Change scope",
    ];
    const chatLines = this.chat.render(
      this.controller,
      innerWidth - sidebarWidth - 1,
      bodyHeight,
      false,
    );
    const divider = theme.fg("border", "│");
    const bodyLines = Array.from(
      { length: bodyHeight },
      (_, rowIndex) =>
        `${padToWidth(sidebarLines[rowIndex] ?? "", sidebarWidth)}${divider}${chatLines[rowIndex] ?? ""}`,
    );
    return frame(theme, [...headerLines, ...bodyLines], width, terminalRows);
  }

  suspend(overlay: OverlayHandle) {
    this.controller.prompting = true;
    const wasVisible = !overlay.isHidden();
    const wasFocused = wasVisible && overlay.isFocused();
    if (wasVisible) {
      overlay.setHidden(true);
    }
    return () => {
      if (this.controller.disposed) {
        return;
      }
      if (wasVisible) {
        overlay.setHidden(false);
      }
      if (wasFocused) {
        overlay.focus();
      }
      this.controller.prompting = false;
    };
  }
}
