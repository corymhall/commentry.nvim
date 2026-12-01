import { randomUUID } from "node:crypto";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { type Editor, matchesKey, type TUI } from "@earendil-works/pi-tui";
import {
  createEditor,
  type Dependencies,
  type Layout,
  NEW_THREAD_ID,
  oneLine,
  persistDraft,
  type ViewHost,
} from "./threads.ts";
import {
  canResend,
  type LocalThreads,
  type Mode,
  ready,
  type Thread,
} from "./workspace.ts";

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type HistoryRead = {
  id: string;
  contentSeq: number;
  abort: AbortController;
};

export class ThreadsController {
  readonly editor: Editor;
  readonly local: LocalThreads;
  editingThreadId?: string;
  saving = false;
  message = "Loading Commentry…";
  warning = false;
  catalogError = "";
  historyError = "";
  help = false;
  disposed = false;
  prompting = false;
  private host?: ViewHost;
  private activeRefresh?: Promise<void>;
  private queuedForceRefresh?: boolean;
  private activeHistoryRead?: HistoryRead;
  private readonly viewAbort = new AbortController();
  private pollTimer?: ReturnType<typeof setInterval>;

  constructor(
    readonly tui: TUI,
    readonly theme: Theme,
    readonly layout: Layout,
    readonly dependencies: Dependencies,
    private readonly done: () => void,
    private readonly lifetime: AbortSignal,
  ) {
    this.local = dependencies.local;
    if (dependencies.cache.catalog) {
      this.message = "";
    }
    this.ensureSelection();
    this.editor = createEditor(tui, theme);
    this.editor.onSubmit = (value) => {
      void this.save(value);
    };
  }

  attach(host: ViewHost) {
    this.host = host;
    this.pollTimer = setInterval(() => {
      if (!this.saving && !this.activeRefresh) {
        void this.refresh();
      }
      this.draw();
    }, 3500);
    this.dependencies.events.addEventListener("settled", this.onSettled);
    this.lifetime.addEventListener("abort", this.dispose, { once: true });
    if (this.lifetime.aborted) {
      this.dispose();
      return;
    }
    void this.loadSelected();
    void this.refresh();
  }

  get all() {
    return this.dependencies.cache.catalog?.items ?? [];
  }

  get history() {
    return this.dependencies.cache.history(this.local.selected);
  }

  get visible() {
    if (this.local.project) {
      return this.all;
    }
    return this.all.filter((thread) => this.local.tracked.has(thread.id));
  }

  get selected() {
    return this.visible.find((thread) => thread.id === this.local.selected);
  }

  get eligible() {
    return this.visible.filter(
      (thread) =>
        ready(thread) &&
        !this.local.drafts.has(thread.id) &&
        this.editingThreadId !== thread.id,
    );
  }

  private canResendThread(thread: Thread) {
    return (
      canResend(thread) &&
      !this.local.drafts.has(thread.id) &&
      this.editingThreadId !== thread.id
    );
  }

  get canResendSelected() {
    return this.selected !== undefined && this.canResendThread(this.selected);
  }

  draw = () => {
    if (!this.disposed) {
      this.tui.requestRender();
    }
  };

  private ensureSelection() {
    if (!this.selected) {
      this.local.selected = this.visible[0]?.id;
    }
  }

  report = (message: string, isWarning = false) => {
    this.message = oneLine(message);
    this.warning = isWarning;
    this.draw();
  };

  private onSettled = () => {
    if (!this.saving && this.all.some((thread) => thread.delivery !== null)) {
      void this.refresh();
    }
  };

  refresh(force = false): Promise<void> {
    if (this.disposed) {
      return Promise.resolve();
    }
    if (this.activeRefresh) {
      this.queuedForceRefresh = force || this.queuedForceRefresh === true;
      return this.activeRefresh;
    }
    const drain = async () => {
      let nextForce: boolean | undefined = force;
      while (nextForce !== undefined && !this.disposed) {
        this.queuedForceRefresh = undefined;
        await this.readView(nextForce);
        nextForce = this.queuedForceRefresh;
      }
    };
    const refreshPromise = drain().finally(() => {
      this.activeRefresh = undefined;
    });
    this.activeRefresh = refreshPromise;
    return refreshPromise;
  }

  private async readView(force: boolean) {
    const { cache, workspace } = this.dependencies;
    const cachedVersions = cache.versions();
    if (this.activeHistoryRead) {
      cachedVersions[this.activeHistoryRead.id] =
        this.activeHistoryRead.contentSeq;
    }
    const request = {
      after: cache.after(force),
      selected: this.selected?.id,
      includeHistory: this.host?.showHistory ?? this.layout === "inbox",
      cached: cachedVersions,
    };
    try {
      const response = await workspace.view(request, this.viewAbort.signal);
      if (this.disposed) {
        return;
      }
      if ("unchanged" in response) {
        cache.advance(response.cursor);
      } else {
        cache.update(response.catalog);
        if (response.history) {
          cache.remember(response.history);
        }
        this.ensureSelection();
      }
      this.catalogError = "";
      if (this.message === "Loading Commentry…") {
        this.message = "";
      }
      void this.loadSelected();
    } catch (error) {
      if (!this.disposed) {
        this.catalogError = oneLine(formatErrorMessage(error));
      }
    } finally {
      this.draw();
    }
  }

  async loadSelected() {
    const showHistory = this.host?.showHistory ?? this.layout === "inbox";
    const selectedThread =
      showHistory && !this.disposed ? this.selected : undefined;
    const currentRead = this.activeHistoryRead;
    const needsLoad =
      selectedThread !== undefined &&
      (this.history?.content ?? -1) < selectedThread.content_seq;

    if (
      needsLoad &&
      currentRead?.id === selectedThread.id &&
      currentRead.contentSeq === selectedThread.content_seq
    ) {
      return;
    }

    currentRead?.abort.abort();
    this.activeHistoryRead = undefined;
    this.historyError = "";
    if (!needsLoad) {
      return;
    }

    const abortController = new AbortController();
    const nextRead: HistoryRead = {
      id: selectedThread.id,
      contentSeq: selectedThread.content_seq,
      abort: abortController,
    };
    this.activeHistoryRead = nextRead;
    const isStillActive = () =>
      !abortController.signal.aborted && !this.disposed;

    try {
      const loaded = await this.dependencies.workspace.thread(
        selectedThread,
        abortController.signal,
      );
      if (isStillActive()) {
        this.dependencies.cache.remember(loaded);
      }
    } catch (error) {
      if (isStillActive()) {
        this.historyError = oneLine(formatErrorMessage(error));
      }
    } finally {
      if (this.activeHistoryRead === nextRead) {
        this.activeHistoryRead = undefined;
        this.draw();
      }
    }
  }

  private async mutate(action: () => Promise<string>, savedMessage?: string) {
    if (this.saving || this.disposed) {
      return;
    }
    this.saving = true;
    this.report("Contacting Executor…");

    let result = "";
    let failed = false;
    try {
      result = await action();
    } catch (error) {
      result = formatErrorMessage(error);
      failed = true;
    }

    if (!failed && savedMessage) {
      this.report(savedMessage);
    }

    try {
      await this.refresh(true);
    } finally {
      this.saving = false;
      if (this.disposed) {
        this.dependencies.reportOutsideView(result, failed);
      } else {
        this.report(result, failed);
      }
    }
  }

  private trackThread = (threadId: string) => {
    if (!this.local.tracked.has(threadId)) {
      this.local.tracked.add(threadId);
      this.dependencies.track(threadId);
    }
  };

  remember(text = this.editor.getText()) {
    const editingId = this.editingThreadId;
    if (!editingId) {
      return;
    }
    const previousDraft = this.local.drafts.get(editingId);
    const entry =
      previousDraft?.text === text
        ? previousDraft
        : { text, key: randomUUID() };
    if (text.trim()) {
      this.local.drafts.set(editingId, entry);
    } else {
      this.local.drafts.delete(editingId);
    }
    this.editingThreadId = undefined;
    this.editor.focused = false;
  }

  edit(threadId: string) {
    this.remember();
    this.host?.setCompactDetail?.(true);
    if (this.layout === "cards" && !this.host?.hasDetail) {
      this.host?.openDetail?.();
    }
    this.editingThreadId = threadId;
    this.editor.focused = true;
    this.editor.setText(this.local.drafts.get(threadId)?.text ?? "");
    this.draw();
  }

  private async save(value: string) {
    const editingId = this.editingThreadId;
    if (!editingId || this.saving) {
      return;
    }
    this.remember(value);
    const draft = this.local.drafts.get(editingId);
    if (!draft) {
      this.draw();
      return;
    }
    const { workspace } = this.dependencies;
    const retryNewThread = () => {
      if (!this.disposed) {
        this.edit(NEW_THREAD_ID);
      }
    };
    await this.mutate(async () => {
      const saved = await persistDraft(
        workspace,
        this.all,
        editingId,
        draft,
        retryNewThread,
      );
      this.trackThread(saved.threadId);
      if (editingId === NEW_THREAD_ID) {
        this.local.selected = saved.threadId;
      }
      if (this.local.drafts.get(editingId) === draft) {
        this.local.drafts.delete(editingId);
      }
      return saved.resolved
        ? "Saved. Reopen this thread before sending."
        : "Saved and ready to send";
    }, "Saved. Updating inbox…");
  }

  select(thread: Thread) {
    if (this.saving || this.disposed) {
      return;
    }
    this.remember();
    this.local.selected = thread.id;
    this.report("");
    void this.loadSelected();
  }

  private send(sendAll: boolean, mode: Mode) {
    const selected = this.selected;
    if (!sendAll && selected && this.canResendThread(selected)) {
      const { workspace, submit } = this.dependencies;
      void this.mutate(async () => {
        const submittedCount = await workspace.resend(
          selected,
          mode,
          submit,
          this.trackThread,
        );
        return submittedCount
          ? `${submittedCount} resent to this Pi session; waiting for acknowledgement`
          : "Nothing submitted. Use d for queued deliveries.";
      });
      return;
    }
    const selectedIsEligible =
      selected !== undefined && this.eligible.includes(selected);
    const targets = sendAll
      ? this.eligible
      : selectedIsEligible
        ? [selected]
        : [];
    if (!targets.length) {
      this.report("Nothing ready. Save a reply first; drafts are not sent.");
      return;
    }
    const { workspace, submit } = this.dependencies;
    void this.mutate(async () => {
      const submittedCount = await workspace.send(
        targets,
        mode,
        submit,
        this.trackThread,
      );
      return submittedCount
        ? `${submittedCount} submitted to this Pi session; waiting for acknowledgement`
        : "Nothing submitted. Use d for queued deliveries.";
    });
  }

  handleInput(data: string) {
    const isKey = (name: string) => matchesKey(data, name);
    if (this.editingThreadId) {
      if (isKey("escape") || isKey("tab")) {
        const editingId = this.editingThreadId;
        this.remember();
        if (this.local.drafts.has(editingId)) {
          this.report("Draft kept in this session");
        }
      } else if (!this.saving) {
        this.editor.handleInput(data);
      }
      this.draw();
      return;
    }

    const host = this.host;
    if (isKey("escape")) {
      if (this.help) {
        this.help = false;
      } else if (host?.hasDetail && host.isExpanded && host.canDock?.()) {
        host.zoom?.(false);
      } else if (host?.hasDetail) {
        host.closeDetail?.();
      } else if (host?.isCompact && host.isCompactDetail) {
        host.setCompactDetail?.(false);
      } else {
        this.dispose();
      }
      this.draw();
      return;
    }

    if (this.saving) {
      return;
    }

    const selected = this.selected;
    const selectionStep = isKey("up") ? -1 : isKey("down") ? 1 : 0;
    const scrollDelta = isKey("pageUp") ? 6 : isKey("pageDown") ? -6 : 0;

    if (selectionStep !== 0) {
      const visibleThreads = this.visible;
      const currentIndex = selected ? visibleThreads.indexOf(selected) : -1;
      const nextIndex = Math.min(
        visibleThreads.length - 1,
        Math.max(0, currentIndex + selectionStep),
      );
      const nextThread = visibleThreads[nextIndex];
      if (nextThread) {
        this.select(nextThread);
      }
    } else if (scrollDelta !== 0 && selected) {
      const currentOffset = this.local.offsets.get(selected.id) ?? 0;
      this.local.offsets.set(
        selected.id,
        Math.max(0, currentOffset + scrollDelta),
      );
    } else if (host?.isCompact && isKey("left")) {
      host.setCompactDetail?.(false);
    } else if (
      host?.isCompact &&
      selected &&
      (isKey("return") || isKey("right"))
    ) {
      host.setCompactDetail?.(true);
    } else {
      this.handleKey(data, selected);
    }

    this.draw();
  }

  private handleKey(key: string, selected?: Thread) {
    const host = this.host;
    const { workspace, submit } = this.dependencies;

    if (key === "?") {
      this.help = !this.help;
      return;
    }
    if (key === "f") {
      void this.refresh(true);
      return;
    }
    if (key === "n") {
      this.edit(NEW_THREAD_ID);
      return;
    }
    if (key === "s" || key === "S" || key === "t") {
      this.send(key === "S", key === "t" ? "steer" : "queue");
      return;
    }
    if (key === "p") {
      this.local.project = !this.local.project;
      this.ensureSelection();
      this.report("");
      void this.loadSelected();
      return;
    }
    if (key === "z" && host?.hasDetail && host.canDock?.()) {
      host.zoom?.(!host.isExpanded);
      return;
    }
    if (!selected) {
      return;
    }
    if (key === "r") {
      if (selected.status === "draft") {
        this.report("Edit this saved draft in Neovim.");
      } else {
        this.edit(selected.id);
      }
      return;
    }
    if (key === "d") {
      void this.mutate(async () => {
        const submittedCount = await workspace.deliverSaved(
          selected,
          submit,
          this.trackThread,
        );
        return submittedCount
          ? "1 submitted to this Pi session"
          : "No queued or sent delivery for this thread";
      });
      return;
    }
    if (key === "m" && this.history?.id === selected.id) {
      void this.mutate(async () => {
        await workspace.seen(selected);
        return "Marked whole thread read";
      });
      return;
    }
    if (key === "x") {
      void this.mutate(async () => {
        await workspace.resolve(selected);
        return selected.status === "resolved" ? "Reopened" : "Resolved";
      });
    }
  }

  dispose = () => {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.lifetime.removeEventListener("abort", this.dispose);
    this.dependencies.events.removeEventListener("settled", this.onSettled);
    this.viewAbort.abort();
    this.activeHistoryRead?.abort.abort();
    clearInterval(this.pollTimer);
    this.host?.onDispose?.();
    this.done();
  };
}
