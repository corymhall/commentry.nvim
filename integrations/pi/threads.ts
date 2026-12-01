import { randomUUID } from "node:crypto";
import {
  type ExtensionContext,
  getMarkdownTheme,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Editor,
  type EditorTheme,
  isKeyRelease,
  isKeyRepeat,
  Markdown,
  matchesKey,
  type OverlayHandle,
  type OverlayOptions,
  type TUI,
  TuiAltScreen,
  type TuiMouseEvent,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import type { ThreadCache } from "./thread-cache.ts";
import {
  type LocalThreads,
  type Message,
  ready,
  type Thread,
  type ThreadHistory,
  type Workspace,
} from "./workspace.ts";

export type Layout = "inbox" | "cards";
type Mode = "queue" | "steer";
type Dependencies = {
  workspace: Workspace;
  cache: ThreadCache;
  events: EventTarget;
  local: LocalThreads;
  ctx: ExtensionContext;
  track: (id: string) => void;
  reportOutsideView: (message: string, failed: boolean) => void;
  submit: (prompt: string, mode: Mode) => unknown;
};
type Rect = { row: number; col: number; width: number; maxHeight: number };
type Geometry = Rect & OverlayOptions;
const NEW = "new-thread";
const safe = (value: string) =>
  value.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "");
const oneLine = (value: string) => safe(value).replace(/\s+/g, " ");
const pad = (value: string, width: number) =>
  truncateToWidth(value, Math.max(0, width), "…", true);
const errorText = (error: unknown) =>
  error instanceof Error ? error.message : String(error);
const equal = (a: Rect, b: Rect) =>
  a.row === b.row &&
  a.col === b.col &&
  a.width === b.width &&
  a.maxHeight === b.maxHeight;

class ThreadsView {
  private timeline?: {
    width: number;
    history: ThreadHistory;
    rows: string[];
  };
  private readonly editor: Editor;
  private editID?: string;
  private saving = false;
  private message = "Loading Commentry…";
  private warning = false;
  private catalogError = "";
  private historyError = "";
  private focusedHere = false;
  private disposed = false;
  private prompting = false;
  private refreshTask?: Promise<void>;
  private queuedRefresh?: boolean;
  private selectionRead?: {
    id: string;
    content: number;
    abort: AbortController;
  };
  private readonly reads = new AbortController();
  private readonly poll: ReturnType<typeof setInterval>;
  private readonly removeCardsInput?: () => void;
  private readonly rail: { handle: OverlayHandle; options: Geometry }[] = [];
  private detail?: {
    handle: OverlayHandle;
    options: Geometry;
    returnFocus?: Component;
  };
  private expanded = false;
  private compactDetail = false;
  private help = false;
  private animation?: ReturnType<typeof setInterval>;
  private dimensions = "";

  constructor(
    private readonly tui: TUI,
    private readonly theme: Theme,
    private readonly layout: Layout,
    private readonly dep: Dependencies,
    private readonly done: () => void,
    private readonly lifetime: AbortSignal,
  ) {
    if (dep.cache.catalog) this.message = "";
    this.ensureSelection();
    const f =
      (key: "accent" | "text" | "muted" | "dim" | "warning") => (s: string) =>
        theme.fg(key, s);
    const e: EditorTheme = {
      borderColor: f("accent"),
      selectList: {
        selectedPrefix: f("accent"),
        selectedText: f("text"),
        description: f("muted"),
        scrollInfo: f("dim"),
        noMatch: f("warning"),
      },
    };
    this.editor = new Editor(tui, e);
    this.editor.onSubmit = (value) => {
      void this.save(value);
    };
    if (layout === "cards") {
      this.mountRail();
      this.removeCardsInput = dep.ctx.ui.onTerminalInput((data) => {
        if (this.prompting) return;
        // A click and the first keystroke can arrive in the same input chunk.
        this.keepMainFocus();
        if (!matchesKey(data, "f8")) return;
        if (!isKeyRelease(data) && !isKeyRepeat(data)) this.toggleCardsFocus();
        return { consume: true };
      });
    }
    this.poll = setInterval(() => {
      if (!this.saving && !this.refreshTask) void this.refresh();
      this.draw();
    }, 3500);
    this.dep.events.addEventListener("settled", this.onSettled);
    this.lifetime.addEventListener("abort", this.dispose, { once: true });
    if (this.lifetime.aborted) this.dispose();
    else {
      void this.loadSelected();
      void this.refresh();
    }
  }

  get focused() {
    return this.focusedHere;
  }
  set focused(value: boolean) {
    this.focusedHere = value;
    this.editor.focused = value && !!this.editID && this.layout === "inbox";
  }
  private get local() {
    return this.dep.local;
  }
  private get all() {
    return this.dep.cache.catalog?.items ?? [];
  }
  private get viewer() {
    return this.dep.cache.catalog?.viewer ?? "";
  }
  private get history() {
    return this.dep.cache.history(this.local.selected);
  }
  private get showHistory() {
    return (
      this.layout === "inbox" ||
      !!(this.detail && !this.detail.handle.isHidden())
    );
  }
  private get visible() {
    return this.local.project
      ? this.all
      : this.all.filter((t) => this.local.tracked.has(t.id));
  }
  private get selected() {
    return this.visible.find((t) => t.id === this.local.selected);
  }
  private get eligible() {
    return this.visible.filter(
      (t) => ready(t) && !this.local.drafts.has(t.id) && this.editID !== t.id,
    );
  }
  private draw() {
    if (!this.disposed) this.tui.requestRender();
  }
  invalidate() {
    this.timeline = undefined;
    this.editor.invalidate();
  }

  private ensureSelection() {
    if (!this.selected) this.local.selected = this.visible[0]?.id;
  }

  private onSettled = () => {
    if (
      !this.saving &&
      this.all.some(
        (thread) =>
          thread.delivery === "queued" ||
          thread.delivery === "not_fetched" ||
          thread.delivery === "awaiting_answer",
      )
    )
      void this.refresh();
  };

  private refresh(force = false): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.refreshTask) {
      // A forced post-mutation read must run even if an older poll is in flight.
      this.queuedRefresh = force || this.queuedRefresh === true;
      return this.refreshTask;
    }
    this.refreshTask = this.drainReads(force).finally(() => {
      this.refreshTask = undefined;
    });
    return this.refreshTask;
  }

  private async drainReads(force: boolean | undefined) {
    while (force !== undefined && !this.disposed) {
      this.queuedRefresh = undefined;
      await this.readView(force);
      force = this.queuedRefresh;
    }
  }

  private async readView(force: boolean) {
    const cache = this.dep.cache;
    const started = performance.now();
    const cached = cache.versions();
    if (this.selectionRead)
      cached[this.selectionRead.id] = this.selectionRead.content;
    try {
      const result = await this.dep.workspace.view(
        {
          after: cache.after(force),
          selected: this.selected?.id,
          defaultSelection: this.local.project
            ? "project"
            : this.local.tracked.size <= 256 // Keep the input bounded.
              ? [...this.local.tracked]
              : undefined,
          includeHistory: this.showHistory,
          cached,
        },
        this.reads.signal,
      );
      if (this.disposed) return;
      if ("unchanged" in result) {
        cache.advance(result.cursor);
      } else {
        cache.update(result.catalog, started);
        if (result.history) cache.remember(result.history);
        this.ensureSelection();
      }
      this.catalogError = "";
      if (this.message === "Loading Commentry…") this.message = "";
      void this.loadSelected();
    } catch (error) {
      if (!this.disposed) this.catalogError = oneLine(errorText(error));
    } finally {
      this.draw();
    }
  }

  private async loadSelected() {
    const thread =
      this.showHistory && !this.disposed ? this.selected : undefined;
    const content = thread?.content_change ?? thread?.last_change;
    const history = this.history;
    const needsRead =
      !!thread && (history?.content ?? history?.cursor) !== content;
    if (
      needsRead &&
      this.selectionRead?.id === thread.id &&
      this.selectionRead.content === content
    )
      return;
    this.selectionRead?.abort.abort();
    this.selectionRead = undefined;
    this.historyError = "";
    if (!needsRead) return;
    const read = {
      id: thread.id,
      content: thread.content_change ?? thread.last_change,
      abort: new AbortController(),
    };
    this.selectionRead = read;
    try {
      const messages = await this.dep.workspace.recent(
        thread,
        read.abort.signal,
      );
      if (!read.abort.signal.aborted && !this.disposed)
        this.dep.cache.remember({
          id: read.id,
          cursor: thread.last_change,
          content: read.content,
          messages,
        });
    } catch (error) {
      if (!read.abort.signal.aborted && !this.disposed)
        this.historyError = oneLine(errorText(error));
    } finally {
      if (this.selectionRead === read) {
        this.selectionRead = undefined;
        this.draw();
      }
    }
  }

  private get statusMessage() {
    return this.warning
      ? this.message
      : this.catalogError || this.historyError || this.message;
  }

  private report(message: string, error = false) {
    this.message = oneLine(message);
    this.warning = error;
    this.draw();
  }

  private async mutate(action: () => Promise<string>, savedMessage?: string) {
    if (this.saving || this.disposed) return;
    this.saving = true;
    this.report("Contacting Executor…");
    let result: string;
    let failed = false;
    try {
      result = await action();
    } catch (error) {
      result = errorText(error);
      failed = true;
    }
    if (!failed && savedMessage) this.report(savedMessage);
    try {
      await this.refresh(true);
    } finally {
      this.saving = false;
      if (this.disposed) this.dep.reportOutsideView(result, failed);
      else this.report(result, failed);
    }
  }

  private track(id: string) {
    if (!this.local.tracked.has(id)) {
      this.local.tracked.add(id);
      this.dep.track(id);
    }
  }

  private remember(text = this.editor.getText()) {
    const id = this.editID;
    if (!id) return;
    const old = this.local.drafts.get(id);
    if (text.trim())
      this.local.drafts.set(
        id,
        old?.text === text ? old : { text, key: randomUUID() },
      );
    else this.local.drafts.delete(id);
    this.editID = undefined;
    this.editor.focused = false;
  }

  private edit(id: string) {
    this.remember();
    if (this.layout === "inbox") this.compactDetail = true;
    if (this.layout === "cards" && !this.detail) this.openDetail();
    this.editID = id;
    this.editor.setText(this.local.drafts.get(id)?.text ?? "");
    this.editor.focused = true;
    this.draw();
  }

  private async save(value: string) {
    const id = this.editID;
    if (!id || this.saving) return;
    this.remember(value);
    const draft = this.local.drafts.get(id);
    if (!draft) return this.draw();
    await this.mutate(async () => {
      if (id === NEW) {
        const [title, ...rest] = draft.text.trim().split("\n");
        const body = rest.join("\n").trim();
        if (!body) {
          if (!this.disposed) this.edit(NEW);
          throw new Error("Enter a title, then the comment on the next line.");
        }
        const created = await this.dep.workspace.create(
          title!,
          body,
          draft.key,
        );
        this.track(created.id);
        this.local.selected = created.id;
      } else {
        const thread = this.all.find((t) => t.id === id);
        if (!thread)
          throw new Error("The thread is no longer in this project view.");
        if (thread.pending)
          throw new Error(
            "Edit this saved draft in Neovim before replying in Pi.",
          );
        await this.dep.workspace.reply(thread, draft.text.trim(), draft.key);
        this.track(id);
      }
      if (this.local.drafts.get(id) === draft) this.local.drafts.delete(id);
      return this.all.find((t) => t.id === id)?.resolved
        ? "Saved. Reopen this thread before sending."
        : "Saved and ready to send";
    }, "Saved. Updating inbox…");
  }

  private select(thread: Thread) {
    if (this.saving || this.disposed) return;
    this.remember();
    this.local.selected = thread.id;
    this.report("");
    void this.loadSelected();
  }

  private send(all: boolean, mode: Mode) {
    const selected = this.selected;
    const work = all
      ? this.eligible
      : selected && this.eligible.includes(selected)
        ? [selected]
        : [];
    if (!work.length)
      return this.report(
        "Nothing ready. Save a reply first; drafts are not sent.",
      );
    void this.mutate(async () => {
      const count = await this.dep.workspace.send(
        work,
        mode,
        this.dep.submit,
        (id) => this.track(id),
      );
      return count
        ? `${count} submitted to this Pi session; waiting for acknowledgement`
        : "Nothing submitted. Use d for saved work routed to this session.";
    });
  }

  handleInput(data: string) {
    if (this.editID) {
      if (matchesKey(data, "escape") || matchesKey(data, "tab")) {
        const id = this.editID;
        this.remember();
        if (this.local.drafts.has(id))
          this.report("Draft kept in this session");
      } else if (!this.saving) this.editor.handleInput(data);
      this.draw();
      return;
    }
    if (matchesKey(data, "escape")) {
      if (this.help) this.help = false;
      else if (this.detail && this.expanded && this.canDock()) this.zoom(false);
      else if (this.detail) this.closeDetail();
      else if (this.compact && this.compactDetail) this.compactDetail = false;
      else this.dispose();
      this.draw();
      return;
    }
    if (this.saving) return;
    const selected = this.selected;
    if (data === "?") this.help = !this.help;
    else if (this.compact && matchesKey(data, "left"))
      this.compactDetail = false;
    else if (
      this.compact &&
      selected &&
      (matchesKey(data, "return") || matchesKey(data, "right"))
    )
      this.compactDetail = true;
    else if (matchesKey(data, "up") || matchesKey(data, "down")) {
      const rows = this.visible;
      const at = rows.indexOf(selected!);
      const next =
        rows[
          Math.max(
            0,
            Math.min(rows.length - 1, at + (matchesKey(data, "up") ? -1 : 1)),
          )
        ];
      if (next) this.select(next);
    } else if (data === "p") {
      this.local.project = !this.local.project;
      this.ensureSelection();
      this.report("");
      void this.loadSelected();
    } else if (data === "f") void this.refresh(true);
    else if (data === "n") this.edit(NEW);
    else if (data === "z" && this.detail && this.canDock())
      this.zoom(!this.expanded);
    else if (data === "r" && selected) {
      if (selected.pending) this.report("Edit this saved draft in Neovim.");
      else this.edit(selected.id);
    } else if (data === "s") this.send(false, "queue");
    else if (data === "S") this.send(true, "queue");
    else if (data === "t") this.send(false, "steer");
    else if (data === "d" && selected)
      void this.mutate(async () => {
        const count = await this.dep.workspace.deliverSaved(
          selected,
          this.dep.submit,
          (id) => this.track(id),
        );
        return count
          ? `${count} submitted to this Pi session`
          : "No unclaimed work routed to this session";
      });
    else if (data === "m" && selected && this.history?.id === selected.id) {
      void this.mutate(async () => {
        // Explicit whole-thread acknowledgement includes attached evidence
        // that Pi does not display. Use only the catalog revision we saw.
        await this.dep.workspace.seen(selected);
        return "Marked whole thread read";
      });
    } else if (data === "x" && selected)
      void this.mutate(async () => {
        await this.dep.workspace.resolve(selected);
        return selected.resolved ? "Reopened" : "Resolved";
      });
    else if (
      selected &&
      (matchesKey(data, "pageUp") || matchesKey(data, "pageDown"))
    ) {
      const old = this.local.offsets.get(selected.id) ?? 0;
      this.local.offsets.set(
        selected.id,
        Math.max(0, old + (matchesKey(data, "pageUp") ? 6 : -6)),
      );
    }
    this.draw();
  }

  handleMouse(event: TuiMouseEvent) {
    if (
      this.layout === "cards" &&
      event.type === "click" &&
      event.button === "left" &&
      event.y === 0
    ) {
      this.toggleCardsFocus();
      return { handled: true };
    }
  }

  private get compact() {
    return this.layout === "inbox" && this.tui.terminal.columns < 76;
  }

  private state(
    thread: Thread,
  ): [string, "muted" | "accent" | "warning" | "success"] {
    switch (thread.delivery) {
      case "needs_attention":
        return ["Needs attention", "warning"];
      case "awaiting_answer":
        return ["Picked up", "accent"];
      case "not_fetched":
        return ["Claimed · not picked up", "accent"];
      case "queued":
        return ["Queued", "muted"];
    }
    if (this.local.drafts.has(thread.id)) return ["Draft", "warning"];
    if (thread.resolved) return ["Resolved", "muted"];
    if (thread.pending) return ["Saved draft", "warning"];
    if (ready(thread)) return ["Ready to send", "success"];
    return ["Open", "muted"];
  }

  private author(message: Message) {
    return message.agent
      ? oneLine(message.agent)
      : message.actor_id === this.viewer
        ? "You"
        : `Member ${oneLine(message.actor_id).slice(0, 6)}`;
  }

  private preview(thread: Thread) {
    const history = this.dep.cache.history(thread.id);
    if (
      (history?.content ?? history?.cursor) !==
      (thread.content_change ?? thread.last_change)
    )
      return "";
    const message = history?.messages.at(-1);
    return message
      ? `${this.author(message)}: ${oneLine(message.body).trim()}`
      : "";
  }

  private badges(thread: Thread) {
    const [label, color] = this.state(thread);
    return [
      this.theme.fg(color, label),
      ...(thread.unread ? [this.theme.fg("accent", "● Unread")] : []),
      ...(thread.resolved && label !== "Resolved"
        ? [this.theme.fg("muted", "Resolved")]
        : []),
      ...(this.local.drafts.has(thread.id) && label !== "Draft"
        ? [this.theme.fg("warning", "Draft")]
        : []),
    ].join(this.theme.fg("dim", " · "));
  }

  private shortcuts(
    actions: readonly (readonly [string, string])[],
    width: number,
    limit = 2,
  ) {
    const lines: string[] = [];
    let row = " ";
    for (const [key, label] of actions) {
      const action = `${this.theme.fg("accent", key)} ${this.theme.fg("muted", label)}`;
      const sep = row === " " ? "" : "   ";
      if (visibleWidth(row + sep + action) > width && row !== " ") {
        lines.push(row);
        if (lines.length >= limit) return lines;
        row = ` ${action}`;
      } else row += sep + action;
    }
    if (row !== " ") lines.push(row);
    return lines;
  }

  private cardThreads(count: number) {
    const rows = this.visible;
    const index = Math.max(
      0,
      rows.findIndex((t) => t.id === this.local.selected),
    );
    const first = Math.min(
      Math.max(0, index - count + 1),
      Math.max(0, rows.length - count),
    );
    return rows.slice(first, first + count);
  }

  private get slots() {
    return this.tui.terminal.rows >= 29 ? 3 : 2;
  }
  private canDock() {
    return this.tui.terminal.columns >= 92 && this.tui.terminal.rows >= 25;
  }
  private railWidth() {
    return Math.min(
      43,
      this.tui.terminal.columns - 1,
      Math.max(24, Math.floor(this.tui.terminal.columns * 0.37)),
    );
  }
  private railRect(index: number): Rect {
    const width = this.railWidth() - (index % 2);
    return {
      width,
      col: this.tui.terminal.columns - width - 1,
      row: 2 + index * 4,
      maxHeight: 4,
    };
  }

  private detailRect(): Rect {
    const { rows, columns } = this.tui.terminal;
    if (this.expanded || !this.canDock()) {
      const width =
        columns >= 75 ? columns - this.railWidth() - 3 : columns - 2;
      return { row: 2, col: 1, width, maxHeight: rows - 3 };
    }
    const width = this.railWidth();
    const row = 2 + 4 * this.slots;
    return { row, col: columns - width - 1, width, maxHeight: rows - row - 1 };
  }

  private mountRail() {
    for (let i = 0; i < 3; i++) {
      const options = {
        ...this.railRect(i),
        nonCapturing: true,
        visible: () => i < this.slots && !!this.cardThreads(this.slots)[i],
      };
      const handle = this.tui.showOverlay(
        {
          invalidate() {},
          render: (width) => {
            const row = this.cardThreads(this.slots)[i];
            if (!row || width < 4) return [];
            const fg = row.id === this.local.selected ? "accent" : "border";
            const border = this.theme.fg(fg, "│");
            const badge = truncateToWidth(` ${this.badges(row)} `, width - 3);
            const marker =
              row.id === this.local.selected
                ? this.theme.fg("accent", "›")
                : " ";
            const title = this.theme.bold(oneLine(row.title));
            const open =
              row.id === this.local.selected &&
              this.detail &&
              !this.detail.handle.isHidden();
            const preview = open ? "Conversation open" : this.preview(row);
            return [
              this.theme.fg(fg, "╭") +
                badge +
                this.theme.fg(
                  fg,
                  `${"─".repeat(width - 2 - visibleWidth(badge))}╮`,
                ),
              `${border}${pad(` ${marker} ${title}`, width - 2)}${border}`,
              `${border}${pad(this.theme.fg("muted", preview ? `   ${preview}` : "   Open conversation"), width - 2)}${border}`,
              this.theme.fg(fg, `╰${"─".repeat(width - 2)}╯`),
            ];
          },
          handleMouse: (event: TuiMouseEvent) => {
            if (event.button !== "left") return;
            if (event.type === "click") {
              const row = this.cardThreads(this.slots)[i];
              if (row && !this.saving) {
                if (row.id !== this.local.selected) this.select(row);
                this.openDetail();
              }
            }
            return event.type === "click" || event.type === "press"
              ? { handled: true }
              : undefined;
          },
        },
        options,
      );
      this.rail.push({ handle, options });
    }
  }

  private openDetail() {
    if (!this.detail) {
      this.expanded = !this.canDock();
      const options = { ...this.detailRect(), nonCapturing: true };
      const view = this;
      const selected = this.cardThreads(this.slots).findIndex(
        (t) => t.id === this.local.selected,
      );
      const handle = this.tui.showOverlay(
        {
          get focused() {
            return view.editor.focused;
          },
          set focused(value) {
            view.editor.focused = value && !!view.editID;
            if (!value) queueMicrotask(() => view.keepMainFocus());
          },
          invalidate: () => this.invalidate(),
          render: (width) =>
            this.frame(
              this.chat(width - 2, options.maxHeight - 2),
              width,
              options.maxHeight,
            ),
          handleInput: (data) => this.handleInput(data),
          handleMouse: (event) => {
            if (event.type !== "click" || event.button !== "left") return;
            this.focusDetail();
            return { handled: true };
          },
        },
        options,
      );
      this.detail = { handle, options };
      if (selected >= 0) this.animate(this.railRect(selected));
    }
    this.focusDetail();
    void this.loadSelected();
  }

  private focusDetail() {
    const detail = this.detail;
    if (!detail || detail.handle.isFocused()) return;
    if (this.tui instanceof TuiAltScreen)
      detail.returnFocus = this.tui.getFocusedComponent() ?? undefined;
    detail.handle.setHidden(false);
    detail.handle.focus();
  }

  private keepMainFocus() {
    if (this.prompting) return;
    const detail = this.detail;
    if (
      !detail?.returnFocus ||
      detail.handle.isHidden() ||
      !(this.tui instanceof TuiAltScreen) ||
      this.tui.getFocusedComponent() !== detail.returnFocus
    )
      return;
    detail.returnFocus = undefined;
    // Pi's editor already handled the click. Release the pending overlay focus restore.
    if (this.expanded || !this.canDock()) this.parkDetail();
    else detail.handle.unfocus();
  }

  private parkDetail() {
    const handle = this.detail?.handle;
    // Keep the live reply editor, but uncover Main. The rail stays visible.
    handle?.unfocus();
    handle?.setHidden(true);
    void this.loadSelected();
  }

  private toggleCardsFocus() {
    if (this.detail?.handle.isFocused()) this.parkDetail();
    else this.openDetail();
  }

  private closeDetail() {
    this.remember();
    clearInterval(this.animation);
    this.animation = undefined;
    this.detail?.handle.unfocus();
    this.detail?.handle.hide();
    this.detail = undefined;
    void this.loadSelected();
    this.draw();
  }

  private zoom(expanded: boolean) {
    if (!this.detail) return;
    const before = { ...this.detail.options };
    this.expanded = expanded;
    this.animate(before);
  }

  private animate(from: Rect) {
    const detail = this.detail;
    if (!detail) return;
    clearInterval(this.animation);
    const start = Date.now();
    const tick = () => {
      const target = this.detailRect();
      const t = Math.min(1, (Date.now() - start) / 160);
      const lerp = (a: number, b: number) =>
        Math.round(a + (b - a) * (1 - (1 - t) ** 3));
      for (const key of ["row", "col", "width", "maxHeight"] as const)
        detail.options[key] = lerp(from[key], target[key]);
      if (t === 1) {
        clearInterval(this.animation);
        this.animation = undefined;
      }
      this.draw();
    };
    tick();
    this.animation = setInterval(tick, 20);
  }

  private sized() {
    const size = `${this.tui.terminal.columns}x${this.tui.terminal.rows}`;
    if (size === this.dimensions) return;
    this.dimensions = size;
    this.rail.forEach((card, index) =>
      Object.assign(card.options, this.railRect(index)),
    );
    if (this.detail && !this.animation)
      Object.assign(this.detail.options, this.detailRect());
    if (this.rail.length) this.draw();
  }

  private frame(rows: string[], width: number, height: number) {
    if (width < 4 || height < 3) return [];
    const wall = this.theme.fg("border", "│");
    const bar = "─".repeat(width - 2);
    return [
      this.theme.fg("border", `╭${bar}╮`),
      ...Array.from(
        { length: height - 2 },
        (_, i) => `${wall}${pad(rows[i] ?? "", width - 2)}${wall}`,
      ),
      this.theme.fg("border", `╰${bar}╯`),
    ];
  }

  private chat(width: number, height: number) {
    if (width < 16 || height < 5) return [" Opening…"];
    const thread = this.selected;
    const edit = this.editID;
    const heading =
      edit === NEW
        ? "New thread · title on first line"
        : thread
          ? oneLine(thread.title)
          : "No selected thread";
    const top = [this.theme.bold(this.theme.fg("accent", ` ${heading}`))];
    if (thread && edit !== NEW) top.push(` ${this.badges(thread)}`);
    top.push(this.theme.fg("border", "─".repeat(width)));
    let messages: string[] = [];
    if (thread && edit !== NEW && this.history?.id === thread.id) {
      if (
        (this.history.content ?? this.history.cursor) <
        (thread.content_change ?? thread.last_change)
      )
        top.push(this.theme.fg("muted", " Refreshing conversation…"));
      if (
        this.timeline?.history !== this.history ||
        this.timeline.width !== width
      ) {
        const markdown = getMarkdownTheme();
        const rows = this.history.messages.flatMap((message) => {
          const author = this.theme.bold(
            this.theme.fg(
              message.agent ? "accent" : "text",
              this.author(message),
            ),
          );
          const date = new Date(message.at);
          const time = Number.isFinite(date.getTime())
            ? `  ${date.toISOString().slice(0, 16).replace("T", " ")} UTC`
            : "";
          const body = new Markdown(safe(message.body), 0, 0, markdown).render(
            width - 4,
          );
          return [
            " " + author + this.theme.fg("muted", time),
            ...body.map((line) => `  ${this.theme.fg("border", "│")} ${line}`),
            "",
          ];
        });
        this.timeline = { history: this.history, width, rows };
      }
      messages = this.timeline.rows.length
        ? this.timeline.rows
        : [" No messages yet."];
    } else if (thread && edit !== NEW)
      messages = [this.theme.fg("muted", " Loading conversation…")];
    else if (edit !== NEW)
      messages = [
        this.theme.fg("muted", " Select a thread or start a new one."),
      ];
    const draft = this.local.drafts.get(
      edit === NEW || !thread ? NEW : thread.id,
    );
    const actions: [string, string][] = [
      ...(thread && !thread.pending
        ? [["r", draft ? "Resume draft" : "Reply"] as [string, string]]
        : []),
      ["n", "New"],
      ...(thread && this.eligible.includes(thread)
        ? [["s", "Send"] as [string, string]]
        : []),
      ...(thread?.delivery === "queued"
        ? [["d", "Deliver saved"] as [string, string]]
        : []),
      ...(thread?.unread ? [["m", "Mark read"] as [string, string]] : []),
      ["?", "Keys"],
      ["Esc", this.compact ? "Back to list" : "Back"],
    ];
    const footer = edit
      ? [
          this.theme.fg(
            "muted",
            " Enter save · Shift+Enter newline · Esc keep",
          ),
          ...this.editor
            .render(width - 2)
            .slice(1, -1)
            .slice(-4)
            .map((line) => ` ${line}`),
        ]
      : [
          ...(draft
            ? [this.theme.fg("warning", ` Draft: ${oneLine(draft.text)}`)]
            : []),
          ...this.shortcuts(actions, width, 3),
        ];
    if (this.help && !edit)
      messages = [
        " Keyboard shortcuts",
        "",
        ...this.shortcuts(this.keys(), width, Infinity),
      ];
    if (this.statusMessage)
      footer.push(
        this.theme.fg(
          this.warning || this.catalogError || this.historyError
            ? "warning"
            : "muted",
          ` ${this.statusMessage}`,
        ),
      );
    const room = Math.max(0, height - top.length - footer.length);
    const offset =
      thread && !this.help
        ? Math.min(
            this.local.offsets.get(thread.id) ?? 0,
            Math.max(0, messages.length - room),
          )
        : 0;
    const end =
      this.help && !edit
        ? Math.min(room, messages.length)
        : messages.length - offset;
    return [
      ...top,
      ...messages.slice(Math.max(0, end - room), end),
      ...Array(Math.max(0, room - end)).fill(""),
      ...footer,
    ];
  }

  private keys(): [string, string][] {
    return [
      ["↑↓", "Select thread"],
      ["PgUp/PgDn", "Scroll"],
      ["n", "New thread"],
      ["r", "Reply / resume draft"],
      ["s", "Send selected"],
      ["S", "Send all ready"],
      ["t", "Steer"],
      ["d", "Deliver saved"],
      ["p", "Change scope"],
      ["f", "Refresh"],
      ["m", "Mark whole thread read"],
      ["x", "Resolve / reopen"],
      ...(this.layout === "cards" ? [["z", "Zoom"] as [string, string]] : []),
      ["? / Esc", "Close keys"],
    ];
  }

  private catalogRows(height: number, width: number) {
    const catalog = this.visible;
    const index = Math.max(
      0,
      catalog.findIndex((t) => t.id === this.local.selected),
    );
    const count = Math.max(1, Math.floor(height / 2));
    const start = Math.min(
      Math.max(0, index - count + 1),
      Math.max(0, catalog.length - count),
    );
    if (!catalog.length)
      return [
        this.theme.fg(
          "muted",
          this.catalogError
            ? " Could not load threads · f Retry"
            : this.dep.cache.catalog
              ? " No threads in this scope"
              : " Loading threads…",
        ),
      ];
    return catalog.slice(start, start + count).flatMap((t) => {
      const selected = t.id === this.local.selected;
      const title = pad(
        `${selected ? " › " : "   "}${oneLine(t.title)}`,
        width,
      );
      return [
        selected
          ? this.theme.style(title, {
              fg: "accent",
              bg: "selectedBg",
              bold: true,
            })
          : title,
        `   ${this.badges(t)}`,
      ];
    });
  }

  render(width: number) {
    this.sized();
    const label = this.local.project
      ? this.dep.workspace.scope.worktree_id
        ? "This worktree"
        : "Project"
      : "This session";
    const unread = this.visible.filter((t) => t.unread).length;
    const attention = this.visible.filter(
      (t) => t.delivery === "needs_attention",
    ).length;
    const counts = [
      ...(attention
        ? [this.theme.fg("warning", `${attention} need attention`)]
        : []),
      `${unread} unread`,
      `${this.eligible.length} ready`,
    ].join(this.theme.fg("dim", " · "));
    if (this.layout === "cards") {
      const focus = this.detail?.handle.isFocused() ? "Main" : "Cards";
      return [
        pad(
          this.theme.bold(
            this.theme.fg("accent", ` Commentry Cards · F8 ${focus}`),
          ),
          width,
        ),
        pad(` ${label} · ${this.statusMessage || counts}`, width),
      ];
    }
    const h = this.tui.terminal.rows;
    const w = width - 2;
    if (w < 28 || h < 12)
      return this.frame(
        [" Enlarge terminal for Commentry. Esc closes."],
        width,
        h,
      );
    const header = [
      this.theme.bold(this.theme.fg("accent", " Commentry Inbox")) +
        this.theme.fg("muted", `  /  ${label}`),
      ` ${counts}`,
      this.theme.fg("border", "─".repeat(w)),
    ];
    const available = h - header.length - 2;
    if (this.compact) {
      const menu = this.shortcuts(
        [
          ["↑↓", "Select"],
          ["Enter", "Open"],
          ["n", "New"],
          ["p", "Scope"],
          ["?", "Keys"],
          ["Esc", "Close"],
        ],
        w,
        3,
      );
      const footer = this.statusMessage
        ? [
            this.theme.fg(
              this.warning || this.catalogError ? "warning" : "muted",
              ` ${this.statusMessage}`,
            ),
            ...menu,
          ]
        : menu;
      const room = Math.max(0, available - footer.length);
      const rows = this.help
        ? [
            " Keyboard shortcuts",
            "",
            ...this.shortcuts(this.keys(), w, Infinity),
          ].slice(0, room)
        : this.catalogRows(room, w);
      const body =
        this.editID || this.compactDetail
          ? this.chat(w, available)
          : [
              ...rows,
              ...Array(Math.max(0, room - rows.length)).fill(""),
              ...footer,
            ];
      return this.frame([...header, ...body], width, h);
    }
    const left = Math.max(23, Math.min(37, Math.floor(w * 0.3)));
    const rows = this.catalogRows(available - 2, left);
    const sidebar = [
      this.theme.bold(
        this.theme.fg("muted", ` Threads (${this.visible.length})`),
      ),
      ...rows,
      " p  Change scope",
    ];
    const chat = this.chat(w - left - 1, available);
    return this.frame(
      [
        ...header,
        ...Array.from(
          { length: available },
          (_, i) =>
            `${pad(sidebar[i] ?? "", left)}${this.theme.fg("border", "│")}${chat[i] ?? ""}`,
        ),
      ],
      width,
      h,
    );
  }

  suspend(overlay: OverlayHandle) {
    this.prompting = true;
    const detail = this.detail?.handle;
    const handles = [overlay, ...this.rail.map((card) => card.handle)];
    if (detail) handles.push(detail);
    const visible = handles.filter((handle) => !handle.isHidden());
    const focused = visible.find((handle) => handle.isFocused());
    for (const handle of visible) handle.setHidden(true);
    return () => {
      if (this.disposed) return;
      for (const handle of visible) handle.setHidden(false);
      focused?.focus();
      this.prompting = false;
    };
  }

  dispose = () => {
    if (this.disposed) return;
    this.disposed = true;
    this.lifetime.removeEventListener("abort", this.dispose);
    this.dep.events.removeEventListener("settled", this.onSettled);
    this.removeCardsInput?.();
    this.reads.abort();
    this.selectionRead?.abort.abort();
    clearInterval(this.poll);
    this.closeDetail();
    this.rail.forEach((c) => c.handle.hide());
    // Pi can dispose the overlay on reload without settling custom().
    this.done();
  };
}

export async function showThreads(
  dep: Dependencies,
  layout: Layout,
  lifetime: AbortSignal,
  registerSuspension: (suspend: () => () => void) => void,
) {
  if (lifetime.aborted) return;
  let view: ThreadsView;
  await dep.ctx.ui.custom<void>(
    (tui, theme, _keys, done) => {
      view = new ThreadsView(tui, theme, layout, dep, done, lifetime);
      return view;
    },
    {
      overlay: true,
      onHandle: (handle) => registerSuspension(() => view.suspend(handle)),
      overlayOptions:
        layout === "inbox"
          ? { width: "100%", anchor: "top-left" }
          : { width: 42, anchor: "top-right", nonCapturing: true },
    },
  );
}
