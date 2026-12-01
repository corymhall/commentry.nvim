import { randomUUID } from "node:crypto";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { type Editor, matchesKey, type TUI } from "@earendil-works/pi-tui";
import {
  createEditor,
  type Dependencies,
  type Layout,
  NEW,
  oneLine,
  persistDraft,
  type ViewHost,
} from "./threads.ts";
import {
  type LocalThreads,
  type Mode,
  ready,
  type Thread,
} from "./workspace.ts";

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export class ThreadsController {
  readonly editor: Editor;
  readonly local: LocalThreads;
  editID?: string;
  saving = false;
  message = "Loading Commentry…";
  warning = false;
  catalogError = "";
  historyError = "";
  help = false;
  disposed = false;
  prompting = false;
  private host?: ViewHost;
  private task?: Promise<void>;
  private queued?: boolean;
  private selRead?: { id: string; content: number; abort: AbortController };
  private readonly reads = new AbortController();
  private poll?: ReturnType<typeof setInterval>;

  constructor(
    readonly tui: TUI,
    readonly theme: Theme,
    readonly layout: Layout,
    readonly dep: Dependencies,
    private readonly done: () => void,
    private readonly lifetime: AbortSignal,
  ) {
    this.local = dep.local;
    if (dep.cache.catalog) this.message = "";
    this.pickFirst();
    this.editor = createEditor(tui, theme);
    this.editor.onSubmit = (value) => void this.save(value);
  }

  attach(host: ViewHost) {
    this.host = host;
    this.poll = setInterval(
      () => (!this.saving && !this.task && void this.refresh(), this.draw()),
      3500,
    );
    this.dep.events.addEventListener("settled", this.onSettled);
    this.lifetime.addEventListener("abort", this.dispose, { once: true });
    if (this.lifetime.aborted) return this.dispose();
    (void this.loadSelected(), void this.refresh());
  }

  get all() {
    return this.dep.cache.catalog?.items ?? [];
  }
  get history() {
    return this.dep.cache.history(this.local.selected);
  }
  get visible() {
    return this.local.project
      ? this.all
      : this.all.filter((t) => this.local.tracked.has(t.id));
  }
  get selected() {
    return this.visible.find((t) => t.id === this.local.selected);
  }
  get eligible() {
    return this.visible.filter(
      (t) => ready(t) && !this.local.drafts.has(t.id) && this.editID !== t.id,
    );
  }

  draw = () => !this.disposed && this.tui.requestRender();
  private pickFirst = () =>
    !this.selected && (this.local.selected = this.visible[0]?.id);
  report = (msg: string, err = false) => (
    (this.message = oneLine(msg)),
    (this.warning = err),
    this.draw()
  );

  private onSettled = () =>
    !this.saving &&
    this.all.some((t) => t.delivery !== null) &&
    void this.refresh();

  refresh(force = false): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.task)
      return ((this.queued = force || this.queued === true), this.task);
    const drain = async () => {
      for (
        let next: boolean | undefined = force;
        next !== undefined && !this.disposed;
        next = this.queued
      ) {
        this.queued = undefined;
        await this.readView(next);
      }
    };
    return (this.task = drain().finally(() => (this.task = undefined)));
  }

  private async readView(force: boolean) {
    const { cache, workspace } = this.dep;
    const cached = cache.versions();
    if (this.selRead) cached[this.selRead.id] = this.selRead.content;
    const req = {
      after: cache.after(force),
      selected: this.selected?.id,
      includeHistory: this.host?.showHistory ?? this.layout === "inbox",
      cached,
    };
    try {
      const res = await workspace.view(req, this.reads.signal);
      if (this.disposed) return;
      if ("unchanged" in res) cache.advance(res.cursor);
      else {
        cache.update(res.catalog);
        if (res.history) cache.remember(res.history);
        this.pickFirst();
      }
      this.catalogError = "";
      if (this.message === "Loading Commentry…") this.message = "";
      void this.loadSelected();
    } catch (e) {
      if (!this.disposed) this.catalogError = oneLine(errMsg(e));
    } finally {
      this.draw();
    }
  }

  async loadSelected() {
    const show = this.host?.showHistory ?? this.layout === "inbox";
    const t = show && !this.disposed ? this.selected : undefined;
    const cur = this.selRead;
    const needs = !!t && (this.history?.content ?? -1) < t.content_seq;
    if (needs && cur?.id === t.id && cur.content === t.content_seq) return;
    cur?.abort.abort();
    ((this.selRead = undefined), (this.historyError = ""));
    if (!needs) return;
    const abort = new AbortController();
    const read = (this.selRead = { id: t.id, content: t.content_seq, abort });
    const live = () => !abort.signal.aborted && !this.disposed;
    try {
      const loaded = await this.dep.workspace.thread(t, abort.signal);
      if (live()) this.dep.cache.remember(loaded);
    } catch (e) {
      if (live()) this.historyError = oneLine(errMsg(e));
    } finally {
      if (this.selRead === read) ((this.selRead = undefined), this.draw());
    }
  }

  private async mutate(action: () => Promise<string>, savedMsg?: string) {
    if (this.saving || this.disposed) return;
    ((this.saving = true), this.report("Contacting Executor…"));
    let result = "",
      failed = false;
    try {
      result = await action();
    } catch (e) {
      ((result = errMsg(e)), (failed = true));
    }
    if (!failed && savedMsg) this.report(savedMsg);
    try {
      await this.refresh(true);
    } finally {
      this.saving = false;
      if (this.disposed) this.dep.reportOutsideView(result, failed);
      else this.report(result, failed);
    }
  }

  private track = (id: string) =>
    !this.local.tracked.has(id) &&
    (this.local.tracked.add(id), this.dep.track(id));

  remember(text = this.editor.getText()) {
    const id = this.editID;
    if (!id) return;
    const old = this.local.drafts.get(id);
    const entry = old?.text === text ? old : { text, key: randomUUID() };
    if (text.trim()) this.local.drafts.set(id, entry);
    else this.local.drafts.delete(id);
    ((this.editID = undefined), (this.editor.focused = false));
  }

  edit(id: string) {
    this.remember();
    this.host?.setCompactDetail?.(true);
    if (this.layout === "cards" && !this.host?.hasDetail)
      this.host?.openDetail?.();
    ((this.editID = id), (this.editor.focused = true));
    this.editor.setText(this.local.drafts.get(id)?.text ?? "");
    this.draw();
  }

  private async save(value: string) {
    const id = this.editID;
    if (!id || this.saving) return;
    this.remember(value);
    const draft = this.local.drafts.get(id);
    if (!draft) return void this.draw();
    const { workspace } = this.dep;
    const retry = () => !this.disposed && this.edit(NEW);
    await this.mutate(async () => {
      const s = await persistDraft(workspace, this.all, id, draft, retry);
      this.track(s.threadId);
      if (id === NEW) this.local.selected = s.threadId;
      if (this.local.drafts.get(id) === draft) this.local.drafts.delete(id);
      return s.resolved
        ? "Saved. Reopen this thread before sending."
        : "Saved and ready to send";
    }, "Saved. Updating inbox…");
  }

  select(t: Thread) {
    if (this.saving || this.disposed) return;
    this.remember();
    ((this.local.selected = t.id), this.report(""));
    void this.loadSelected();
  }

  private send(all: boolean, mode: Mode) {
    const sel = this.selected;
    const ok = sel && this.eligible.includes(sel);
    const work = all ? this.eligible : ok ? [sel] : [];
    if (!work.length)
      return this.report(
        "Nothing ready. Save a reply first; drafts are not sent.",
      );
    const { workspace, submit } = this.dep;
    void this.mutate(async () => {
      const n = await workspace.send(work, mode, submit, this.track);
      return n
        ? `${n} submitted to this Pi session; waiting for acknowledgement`
        : "Nothing submitted. Use d for queued deliveries.";
    });
  }

  handleInput(data: string) {
    const key = (k: string) => matchesKey(data, k);
    if (this.editID) {
      if (key("escape") || key("tab")) {
        const id = this.editID;
        this.remember();
        if (this.local.drafts.has(id))
          this.report("Draft kept in this session");
      } else if (!this.saving) this.editor.handleInput(data);
      return void this.draw();
    }
    const h = this.host;
    if (key("escape")) {
      if (this.help) this.help = false;
      else if (h?.hasDetail && h.isExpanded && h.canDock?.()) h.zoom?.(false);
      else if (h?.hasDetail) h.closeDetail?.();
      else if (h?.isCompact && h.isCompactDetail) h.setCompactDetail?.(false);
      else this.dispose();
      return void this.draw();
    }
    if (this.saving) return;
    const sel = this.selected;
    const step = key("up") ? -1 : key("down") ? 1 : 0;
    const pg = key("pageUp") ? 6 : key("pageDown") ? -6 : 0;
    if (step) {
      const rows = this.visible;
      const i = Math.min(
        rows.length - 1,
        Math.max(0, rows.indexOf(sel!) + step),
      );
      if (rows[i]) this.select(rows[i]);
    } else if (pg && sel) {
      this.local.offsets.set(
        sel.id,
        Math.max(0, (this.local.offsets.get(sel.id) ?? 0) + pg),
      );
    } else if (h?.isCompact && key("left")) h.setCompactDetail?.(false);
    else if (h?.isCompact && sel && (key("return") || key("right")))
      h.setCompactDetail?.(true);
    else this.handleKey(data, sel);
    this.draw();
  }

  private handleKey(k: string, sel?: Thread) {
    const h = this.host;
    const { workspace: ws, submit } = this.dep;
    if (k === "?") this.help = !this.help;
    else if (k === "f") void this.refresh(true);
    else if (k === "n") this.edit(NEW);
    else if (k === "s" || k === "S" || k === "t")
      this.send(k === "S", k === "t" ? "steer" : "queue");
    else if (k === "p") {
      this.local.project = !this.local.project;
      this.pickFirst();
      this.report("");
      void this.loadSelected();
    } else if (k === "z" && h?.hasDetail && h.canDock?.())
      h.zoom?.(!h.isExpanded);
    else if (!sel) return;
    else if (k === "r")
      sel.status === "draft"
        ? this.report("Edit this saved draft in Neovim.")
        : this.edit(sel.id);
    else if (k === "d")
      void this.mutate(async () =>
        (await ws.deliverQueued(sel, submit, this.track))
          ? "1 submitted to this Pi session"
          : "No queued work for this thread",
      );
    else if (k === "m" && this.history?.id === sel.id)
      void this.mutate(
        async () => (await ws.seen(sel), "Marked whole thread read"),
      );
    else if (k === "x")
      void this.mutate(
        async () => (
          await ws.resolve(sel),
          sel.status === "resolved" ? "Reopened" : "Resolved"
        ),
      );
  }

  dispose = () => {
    if (this.disposed) return;
    this.disposed = true;
    this.lifetime.removeEventListener("abort", this.dispose);
    this.dep.events.removeEventListener("settled", this.onSettled);
    (this.reads.abort(), this.selRead?.abort.abort(), clearInterval(this.poll));
    (this.host?.onDispose?.(), this.done());
  };
}
