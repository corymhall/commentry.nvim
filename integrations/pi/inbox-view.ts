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
  NEW,
  oneLine,
  pad,
  safe,
  shortcuts,
  type ViewHost,
} from "./threads.ts";
import { ready, type Thread, type ThreadHistory } from "./workspace.ts";

export function threadPreview(ctrl: ThreadsController, t: Thread) {
  const h = ctrl.dep.cache.history(t.id);
  const m = h && h.content >= t.content_seq ? h.messages.at(-1) : undefined;
  return m ? `${authorLabel(m)}: ${oneLine(m.body).trim()}` : "";
}

const stateLabels = {
  working: ["Working", "accent"],
  sent: ["Sent", "accent"],
  queued: ["Queued", "muted"],
} as const;

export function badges(ctrl: ThreadsController, t: Thread) {
  const st: readonly [string, "muted" | "accent" | "warning" | "success"] =
    t.delivery
      ? stateLabels[t.delivery.state]
      : ctrl.local.drafts.has(t.id)
        ? ["Draft", "warning"]
        : t.status === "resolved"
          ? ["Resolved", "muted"]
          : t.status === "draft"
            ? ["Saved draft", "warning"]
            : ready(t)
              ? ["Ready to send", "success"]
              : ["Open", "muted"];
  const parts = [ctrl.theme.fg(st[1], st[0])];
  if (t.unread) parts.push(ctrl.theme.fg("accent", "● Unread"));
  if (t.status === "resolved" && st[0] !== "Resolved")
    parts.push(ctrl.theme.fg("muted", "Resolved"));
  if (ctrl.local.drafts.has(t.id) && st[0] !== "Draft")
    parts.push(ctrl.theme.fg("warning", "Draft"));
  return parts.join(ctrl.theme.fg("dim", " · "));
}

export const countsSummary = (ctrl: ThreadsController) =>
  `${ctrl.visible.filter((t) => t.unread).length} unread${ctrl.theme.fg("dim", " · ")}${ctrl.eligible.length} ready`;

export const scopeLabel = (ctrl: ThreadsController) =>
  !ctrl.local.project
    ? "This session"
    : isWorktreeScoped(ctrl.dep.workspace.scope)
      ? "This worktree"
      : "Project";

export const statusText = (ctrl: ThreadsController) =>
  ctrl.warning
    ? ctrl.message
    : ctrl.catalogError || ctrl.historyError || ctrl.message;

const compactMenu = "↑↓:Select|Enter:Open|n:New|p:Scope|?:Keys|Esc:Close"
  .split("|")
  .map((p) => p.split(":") as [string, string]);

export class ChatRenderer {
  private timeline?: { width: number; history: ThreadHistory; rows: string[] };
  invalidate() {
    this.timeline = undefined;
  }

  private renderMessages(theme: Theme, hist: ThreadHistory, w: number) {
    if (this.timeline?.history === hist && this.timeline.width === w)
      return this.timeline.rows;
    const md = getMarkdownTheme();
    const rows = hist.messages.flatMap((m) => {
      const who = theme.bold(
        theme.fg(m.author_kind === "agent" ? "accent" : "text", authorLabel(m)),
      );
      const d = new Date(m.created_at);
      const at = Number.isFinite(d.getTime())
        ? `  ${d.toISOString().slice(0, 16).replace("T", " ")} UTC`
        : "";
      const body = new Markdown(safe(m.body), 0, 0, md).render(w - 4);
      return [
        ` ${who}${theme.fg("muted", at)}`,
        ...body.map((l) => `  ${theme.fg("border", "│")} ${l}`),
        "",
      ];
    });
    return (this.timeline = { history: hist, width: w, rows }).rows;
  }

  render(ctrl: ThreadsController, w: number, h: number, compact: boolean) {
    if (w < 16 || h < 5) return [" Opening…"];
    const theme = ctrl.theme;
    const t = ctrl.selected;
    const edit = ctrl.editID;
    const title =
      edit === NEW
        ? "New thread · title on first line"
        : t
          ? oneLine(t.title)
          : "No selected thread";
    const top = [theme.bold(theme.fg("accent", ` ${title}`))];
    if (t && edit !== NEW) top.push(` ${badges(ctrl, t)}`);
    top.push(theme.fg("border", "─".repeat(w)));

    let msgs: string[] = [];
    const hist = ctrl.history;
    if (t && edit !== NEW && hist?.id === t.id) {
      if (hist.content < t.content_seq)
        top.push(theme.fg("muted", " Refreshing conversation…"));
      const rows = this.renderMessages(theme, hist, w);
      msgs = rows.length ? rows : [" No messages yet."];
    } else if (t && edit !== NEW)
      msgs = [theme.fg("muted", " Loading conversation…")];
    else if (edit !== NEW)
      msgs = [theme.fg("muted", " Select a thread or start a new one.")];

    const draft = ctrl.local.drafts.get(edit === NEW || !t ? NEW : t.id);
    const acts: [string, string][] = [];
    if (t && t.status !== "draft")
      acts.push(["r", draft ? "Resume draft" : "Reply"]);
    acts.push(["n", "New"]);
    if (t && ctrl.eligible.includes(t)) acts.push(["s", "Send"]);
    if (t?.delivery?.state === "queued") acts.push(["d", "Deliver queued"]);
    if (t?.unread) acts.push(["m", "Mark read"]);
    acts.push(["?", "Keys"], ["Esc", compact ? "Back to list" : "Back"]);

    const footer = edit
      ? [
          theme.fg("muted", " Enter save · Shift+Enter newline · Esc keep"),
          ...ctrl.editor
            .render(w - 2)
            .slice(1, -1)
            .slice(-4)
            .map((l) => ` ${l}`),
        ]
      : [
          ...(draft
            ? [theme.fg("warning", ` Draft: ${oneLine(draft.text)}`)]
            : []),
          ...shortcuts(theme, acts, w, 3),
        ];
    if (ctrl.help && !edit)
      msgs = [
        " Keyboard shortcuts",
        "",
        ...shortcuts(theme, helpKeys(ctrl.layout === "cards"), w, Infinity),
      ];
    const msg = statusText(ctrl);
    if (msg) {
      const err =
        ctrl.warning || Boolean(ctrl.catalogError || ctrl.historyError);
      footer.push(theme.fg(err ? "warning" : "muted", ` ${msg}`));
    }
    const room = Math.max(0, h - top.length - footer.length);
    const off =
      t && !ctrl.help
        ? Math.min(
            ctrl.local.offsets.get(t.id) ?? 0,
            Math.max(0, msgs.length - room),
          )
        : 0;
    const end =
      ctrl.help && !edit ? Math.min(room, msgs.length) : msgs.length - off;
    return [
      ...top,
      ...msgs.slice(Math.max(0, end - room), end),
      ...Array<string>(Math.max(0, room - end)).fill(""),
      ...footer,
    ];
  }
}

export class InboxView implements Component, ViewHost {
  private focusedHere = false;
  private compactDetail = false;
  private readonly chat = new ChatRenderer();
  readonly showHistory = true;

  constructor(private readonly ctrl: ThreadsController) {
    ctrl.attach(this);
  }
  get focused() {
    return this.focusedHere;
  }
  set focused(v: boolean) {
    this.focusedHere = v;
    this.ctrl.editor.focused = v && !!this.ctrl.editID;
  }
  get isCompact() {
    return this.ctrl.tui.terminal.columns < 76;
  }
  get isCompactDetail() {
    return this.compactDetail;
  }
  setCompactDetail(open: boolean) {
    this.compactDetail = open;
  }
  invalidate() {
    this.chat.invalidate();
    this.ctrl.editor.invalidate();
  }
  handleInput = (data: string) => this.ctrl.handleInput(data);

  private catalogRows(h: number, w: number) {
    const cat = this.ctrl.visible;
    if (!cat.length) {
      const text = this.ctrl.catalogError
        ? " Could not load threads · f Retry"
        : this.ctrl.dep.cache.catalog
          ? " No threads in this scope"
          : " Loading threads…";
      return [this.ctrl.theme.fg("muted", text)];
    }
    const idx = Math.max(
      0,
      cat.findIndex((t) => t.id === this.ctrl.local.selected),
    );
    const count = Math.max(1, Math.floor(h / 2));
    const start = Math.min(
      Math.max(0, idx - count + 1),
      Math.max(0, cat.length - count),
    );
    return cat.slice(start, start + count).flatMap((t) => {
      const sel = t.id === this.ctrl.local.selected;
      const title = pad(`${sel ? " › " : "   "}${oneLine(t.title)}`, w);
      return [
        sel
          ? this.ctrl.theme.style(title, {
              fg: "accent",
              bg: "selectedBg",
              bold: true,
            })
          : title,
        `   ${badges(this.ctrl, t)}`,
      ];
    });
  }

  render(width: number) {
    const theme = this.ctrl.theme;
    const h = this.ctrl.tui.terminal.rows;
    const w = width - 2;
    if (w < 28 || h < 12)
      return frame(
        theme,
        [" Enlarge terminal for Commentry. Esc closes."],
        width,
        h,
      );
    const header = [
      theme.bold(theme.fg("accent", " Commentry Inbox")) +
        theme.fg("muted", `  /  ${scopeLabel(this.ctrl)}`),
      ` ${countsSummary(this.ctrl)}`,
      theme.fg("border", "─".repeat(w)),
    ];
    const avail = h - header.length - 2;
    if (this.isCompact) {
      const menu = shortcuts(theme, compactMenu, w, 3);
      const err = this.ctrl.warning || Boolean(this.ctrl.catalogError);
      const msg = statusText(this.ctrl);
      const footer = msg
        ? [theme.fg(err ? "warning" : "muted", ` ${msg}`), ...menu]
        : menu;
      const room = Math.max(0, avail - footer.length);
      const rows = this.ctrl.help
        ? [
            " Keyboard shortcuts",
            "",
            ...shortcuts(theme, helpKeys(false), w, Infinity),
          ].slice(0, room)
        : this.catalogRows(room, w);
      const body =
        this.ctrl.editID || this.compactDetail
          ? this.chat.render(this.ctrl, w, avail, true)
          : [
              ...rows,
              ...Array<string>(Math.max(0, room - rows.length)).fill(""),
              ...footer,
            ];
      return frame(theme, [...header, ...body], width, h);
    }
    const left = Math.max(23, Math.min(37, Math.floor(w * 0.3)));
    const side = [
      theme.bold(theme.fg("muted", ` Threads (${this.ctrl.visible.length})`)),
      ...this.catalogRows(avail - 2, left),
      " p  Change scope",
    ];
    const pane = this.chat.render(this.ctrl, w - left - 1, avail, false);
    const wall = theme.fg("border", "│");
    const body = Array.from(
      { length: avail },
      (_, i) => `${pad(side[i] ?? "", left)}${wall}${pane[i] ?? ""}`,
    );
    return frame(theme, [...header, ...body], width, h);
  }

  suspend(overlay: OverlayHandle) {
    this.ctrl.prompting = true;
    const vis = !overlay.isHidden();
    const foc = vis && overlay.isFocused();
    if (vis) overlay.setHidden(true);
    return () => {
      if (this.ctrl.disposed) return;
      if (vis) overlay.setHidden(false);
      if (foc) overlay.focus();
      this.ctrl.prompting = false;
    };
  }
}
