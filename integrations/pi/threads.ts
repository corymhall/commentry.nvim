import { randomUUID } from "node:crypto";
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
  Editor,
  type EditorTheme,
  matchesKey,
  type OverlayHandle,
  type OverlayOptions,
  type TUI,
  type TuiMouseEvent,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import {
  type LocalThreads,
  type Message,
  ready,
  type Thread,
  Workspace,
} from "./workspace.ts";

export type Layout = "inbox" | "cards";
type Mode = "queue" | "steer";
type Dependencies = {
  workspace: Workspace;
  local: LocalThreads;
  ctx: ExtensionContext;
  track: (id: string) => void;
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
  private all: Thread[] = [];
  private viewer = "";
  private history?: { id: string; cursor: number; messages: Message[] };
  private timeline?: {
    width: number;
    history: NonNullable<ThreadsView["history"]>;
    rows: string[];
  };
  private readonly editor: Editor;
  private editID?: string;
  private saving = false;
  private message = "Loading Commentry…";
  private warning = false;
  private focusedHere = false;
  private disposed = false;
  private refreshTask?: Promise<void>;
  private refreshAgain = false;
  private readonly reads = new AbortController();
  private readonly poll: ReturnType<typeof setInterval>;
  private readonly rail: { handle: OverlayHandle; options: Geometry }[] = [];
  private detail?: { handle: OverlayHandle; options: Geometry };
  private expanded = false;
  private animation?: ReturnType<typeof setInterval>;
  private dimensions = "";

  constructor(
    private readonly tui: TUI,
    private readonly theme: Theme,
    private readonly layout: Layout,
    private readonly dep: Dependencies,
    private readonly done: () => void,
  ) {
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
    if (layout === "cards") this.mountRail();
    this.poll = setInterval(() => {
      if (!this.saving && !this.refreshTask) void this.refresh();
      this.draw();
    }, 3500);
    void this.refresh();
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

  private refresh(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.refreshTask) {
      this.refreshAgain = true;
      return this.refreshTask;
    }
    // A save must await a post-mutation read even when an older poll is in flight.
    this.refreshTask = this.drainReads().finally(() => {
      this.refreshTask = undefined;
    });
    return this.refreshTask;
  }

  private async drainReads() {
    do {
      this.refreshAgain = false;
      await this.readView();
    } while (this.refreshAgain && !this.disposed);
  }

  private async readView() {
    const oldMessage = this.message;
    try {
      const [threads, viewer] = await Promise.all([
        this.dep.workspace.list(this.reads.signal),
        this.viewer
          ? Promise.resolve({ actor_id: this.viewer })
          : this.dep.workspace.viewer(this.reads.signal),
      ]);
      this.all = threads;
      this.viewer = viewer.actor_id;
      if (this.disposed) return;
      if (!this.selected) this.local.selected = this.visible[0]?.id;
      if (this.message === oldMessage && oldMessage === "Loading Commentry…")
        this.message = "";
      const selected = this.selected;
      if (
        selected &&
        (this.layout === "inbox" || this.detail) &&
        (this.history?.id !== selected.id ||
          this.history.cursor !== selected.last_change)
      ) {
        const messages = await this.dep.workspace.recent(
          selected,
          this.reads.signal,
        );
        if (this.selected?.id === selected.id && !this.disposed)
          this.history = {
            id: selected.id,
            cursor: selected.last_change,
            messages,
          };
      }
    } catch (error) {
      if (!this.disposed) this.report(errorText(error), true);
    } finally {
      this.draw();
    }
  }

  private report(message: string, error = false) {
    this.message = oneLine(message);
    this.warning = error;
    this.draw();
  }

  private async mutate(action: () => Promise<string>) {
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
    try {
      await this.refresh();
    } finally {
      this.saving = false;
      this.report(result, failed);
    }
  }

  private track(id: string) {
    if (!this.disposed && !this.local.tracked.has(id)) {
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
    });
  }

  private select(thread: Thread) {
    if (this.saving || this.disposed) return;
    this.remember();
    this.local.selected = thread.id;
    this.report("");
    void this.refresh();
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
      const count = await this.dep.workspace.send(work, mode, this.dep.submit);
      if (count) for (const thread of work) this.track(thread.id);
      return count
        ? `${count} submitted to this Pi session; waiting for acknowledgement`
        : "Nothing submitted. Use d for saved work routed to this session.";
    });
  }

  handleInput(data: string) {
    if (this.editID) {
      if (matchesKey(data, "escape") || matchesKey(data, "tab"))
        this.remember();
      else if (!this.saving) this.editor.handleInput(data);
      this.draw();
      return;
    }
    if (matchesKey(data, "escape")) {
      if (this.detail && this.expanded && this.canDock()) this.zoom(false);
      else if (this.detail) this.closeDetail();
      else this.done();
      return;
    }
    if (this.saving) return;
    const selected = this.selected;
    if (matchesKey(data, "up") || matchesKey(data, "down")) {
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
      if (!this.selected) this.local.selected = this.visible[0]?.id;
      this.report("");
      void this.refresh();
    } else if (data === "f") void this.refresh();
    else if (data === "n") this.edit(NEW);
    else if (data === "z" && this.detail && this.canDock())
      this.zoom(!this.expanded);
    else if (
      matchesKey(data, "enter") &&
      this.layout === "cards" &&
      !this.detail &&
      selected
    )
      this.openDetail();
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
        );
        return count
          ? `${count} submitted to this Pi session`
          : "No unclaimed work routed to this session";
      });
    else if (data === "m" && selected && this.history?.id === selected.id) {
      const viewed = { ...selected, last_change: this.history.cursor };
      void this.mutate(async () => {
        await this.dep.workspace.seen(viewed);
        return "Marked read";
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

  private status(thread: Thread) {
    if (this.local.drafts.has(thread.id)) return "Draft";
    if (thread.resolved) return "Resolved";
    if (thread.pending) return "Saved draft";
    if (thread.unsent) return thread.unread ? "Ready · unread" : "Ready";
    if (thread.unread) return "New reply";
    switch (thread.delivery) {
      case "awaiting_answer":
        return "Acknowledged";
      case "not_fetched":
        return "Submitted";
      case "needs_attention":
        return "Needs attention";
      case "queued":
        return "Queued";
      default:
        return "Open";
    }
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
            return [
              this.theme.fg(fg, `╭${"─".repeat(width - 2)}╮`),
              `${border}${pad(` ${oneLine(row.title)}`, width - 2)}${border}`,
              `${border}${pad(this.theme.fg("muted", ` ${this.status(row)}${row.id === this.local.selected ? " · selected" : ""}`), width - 2)}${border}`,
              this.theme.fg(fg, `╰${"─".repeat(width - 2)}╯`),
            ];
          },
          handleMouse: (event: TuiMouseEvent) => {
            if (event.button !== "left") return;
            if (event.type === "click") {
              const row = this.cardThreads(this.slots)[i];
              if (row && !this.saving) {
                this.select(row);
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
          },
          invalidate: () => this.invalidate(),
          render: (width) =>
            this.frame(
              this.chat(width - 2, options.maxHeight - 2),
              width,
              options.maxHeight,
            ),
          handleInput: (data) => this.handleInput(data),
        },
        options,
      );
      this.detail = { handle, options };
      if (selected >= 0) this.animate(this.railRect(selected));
    }
    this.detail.handle.focus();
    void this.refresh();
  }

  private closeDetail() {
    this.remember();
    clearInterval(this.animation);
    this.detail?.handle.unfocus({ target: this });
    this.detail?.handle.hide();
    this.detail = undefined;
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
    const top = [this.theme.fg("accent", ` ${heading}`)];
    let messages: string[] = [];
    if (thread && edit !== NEW && this.history?.id === thread.id) {
      if (
        this.timeline?.history !== this.history ||
        this.timeline.width !== width
      ) {
        const rows = this.history.messages.flatMap(
          ({ agent, actor_id, body }) => [
            this.theme.fg(
              "muted",
              ` ${agent ? oneLine(agent) : actor_id === this.viewer ? "You" : `Member ${oneLine(actor_id).slice(0, 6)}`}`,
            ),
            ...wrapTextWithAnsi(safe(body), width - 3).map((l) => `  ${l}`),
            "",
          ],
        );
        this.timeline = { history: this.history, width, rows };
      }
      messages = this.timeline.rows;
    } else if (thread && edit !== NEW) messages = [" Loading conversation…"];
    const draft = thread && this.local.drafts.get(thread.id);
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
          draft
            ? this.theme.fg("accent", ` Draft: ${oneLine(draft.text)}  [r]`)
            : width < 55
              ? " r Reply · n New · s Send"
              : " r Reply · n New · s Send · S Send All Ready",
          ...(width < 55
            ? [" S Send All Ready · t Steer", " d Deliver · m Read · x Resolve"]
            : [" t Steer · d Deliver saved · m Read · x Resolve"]),
          this.layout === "cards"
            ? " ↑↓ Thread · z Zoom · p Scope · Esc Back"
            : " ↑↓ Thread · p Scope · PgUp/PgDn Scroll · Esc Close",
        ];
    if (this.message)
      footer.push(
        this.theme.fg(this.warning ? "warning" : "muted", ` ${this.message}`),
      );
    const room = Math.max(0, height - top.length - footer.length);
    const offset = thread
      ? Math.min(
          this.local.offsets.get(thread.id) ?? 0,
          Math.max(0, messages.length - room),
        )
      : 0;
    const end = messages.length - offset;
    return [
      ...top,
      ...messages.slice(Math.max(0, end - room), end),
      ...Array(Math.max(0, room - end)).fill(""),
      ...footer,
    ];
  }

  render(width: number) {
    this.sized();
    const label = this.local.project ? "Project" : "This session";
    const status = `${this.dep.ctx.isIdle() ? "Pi idle" : "Pi working"} · ${this.eligible.length} ready`;
    if (this.layout === "cards")
      return [
        this.theme.fg("accent", pad(` Commentry Cards · ${label}`, width)),
        pad(` ${this.message || status}`, width),
      ];
    const h = this.tui.terminal.rows;
    const w = width - 2;
    if (w < 36 || h < 10)
      return this.frame(
        [" Enlarge terminal for Commentry. Esc closes."],
        width,
        h,
      );
    const left = Math.max(15, Math.min(32, Math.floor(w * 0.28)));
    const available = h - 4;
    const catalog = this.visible;
    const index = Math.max(
      0,
      catalog.findIndex((t) => t.id === this.local.selected),
    );
    const count = Math.max(1, Math.floor((available - 1) / 2));
    const start = Math.min(
      Math.max(0, index - count + 1),
      Math.max(0, catalog.length - count),
    );
    const rows = catalog
      .slice(start, start + count)
      .flatMap((t) => [
        this.theme.fg(
          t.id === this.local.selected ? "accent" : "text",
          `${t.id === this.local.selected ? " › " : "   "}${oneLine(t.title)}`,
        ),
        this.theme.fg("muted", `   ${this.status(t)}`),
      ]);
    if (!rows.length) rows.push(" No threads · p Scope");
    const chat = this.chat(w - left - 1, available);
    return this.frame(
      [
        this.theme.fg("accent", ` Commentry Inbox · ${label} · ${status}`),
        "",
        ...Array.from(
          { length: available },
          (_, i) =>
            `${pad(rows[i] ?? "", left)}${this.theme.fg("border", "│")}${chat[i] ?? ""}`,
        ),
      ],
      width,
      h,
    );
  }

  dispose() {
    this.disposed = true;
    this.remember();
    this.reads.abort();
    clearInterval(this.poll);
    clearInterval(this.animation);
    this.detail?.handle.hide();
    this.rail.forEach((c) => c.handle.hide());
  }
}

export async function showThreads(dep: Dependencies, layout: Layout) {
  await dep.ctx.ui.custom<void>(
    (tui, theme, _keys, done) => new ThreadsView(tui, theme, layout, dep, done),
    {
      overlay: true,
      overlayOptions:
        layout === "inbox"
          ? { width: "100%", anchor: "top-left" }
          : { width: 42, anchor: "top-right" },
    },
  );
}
