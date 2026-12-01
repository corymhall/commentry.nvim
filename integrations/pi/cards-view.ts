import {
  type Component,
  isKeyRelease,
  isKeyRepeat,
  matchesKey,
  type OverlayHandle,
  type OverlayOptions,
  TuiAltScreen,
  type TuiMouseEvent,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import type { ThreadsController } from "./controller.ts";
import {
  badges,
  ChatRenderer,
  countsSummary,
  scopeLabel,
  statusText,
  threadPreview,
} from "./inbox-view.ts";
import { frame, oneLine, pad, type ViewHost } from "./threads.ts";

type Rect = { row: number; col: number; width: number; maxHeight: number };
type Geometry = Rect & OverlayOptions;

export class CardsView implements Component, ViewHost {
  private readonly chat = new ChatRenderer();
  private readonly rail: { handle: OverlayHandle; options: Geometry }[] = [];
  private readonly removeInput: () => void;
  private detail?: {
    handle: OverlayHandle;
    options: Geometry;
    returnFocus?: Component;
  };
  private expanded = false;
  private animation?: ReturnType<typeof setInterval>;
  private dimensions = "";

  constructor(private readonly ctrl: ThreadsController) {
    this.mountRail();
    this.removeInput = ctrl.dep.ctx.ui.onTerminalInput((data) => {
      if (this.ctrl.prompting) return;
      this.keepMainFocus();
      if (!matchesKey(data, "f8")) return;
      if (!isKeyRelease(data) && !isKeyRepeat(data)) this.toggleCardsFocus();
      return { consume: true };
    });
    ctrl.attach(this);
  }

  get showHistory() {
    return !!(this.detail && !this.detail.handle.isHidden());
  }
  get hasDetail() {
    return Boolean(this.detail);
  }
  get isExpanded() {
    return this.expanded;
  }
  private get slots() {
    return this.ctrl.tui.terminal.rows >= 29 ? 3 : 2;
  }
  canDock() {
    return (
      this.ctrl.tui.terminal.columns >= 92 && this.ctrl.tui.terminal.rows >= 25
    );
  }

  private railWidth() {
    const c = this.ctrl.tui.terminal.columns;
    return Math.min(43, c - 1, Math.max(24, Math.floor(c * 0.37)));
  }

  private railRect(i: number): Rect {
    const width = this.railWidth() - (i % 2);
    return {
      width,
      col: this.ctrl.tui.terminal.columns - width - 1,
      row: 2 + i * 4,
      maxHeight: 4,
    };
  }

  private detailRect(): Rect {
    const { rows, columns } = this.ctrl.tui.terminal;
    if (this.expanded || !this.canDock()) {
      return {
        row: 2,
        col: 1,
        width: columns >= 75 ? columns - this.railWidth() - 3 : columns - 2,
        maxHeight: rows - 3,
      };
    }
    const width = this.railWidth();
    const row = 2 + 4 * this.slots;
    return { row, col: columns - width - 1, width, maxHeight: rows - row - 1 };
  }

  private cardThreads(count: number) {
    const rows = this.ctrl.visible;
    const idx = Math.max(
      0,
      rows.findIndex((t) => t.id === this.ctrl.local.selected),
    );
    const first = Math.min(
      Math.max(0, idx - count + 1),
      Math.max(0, rows.length - count),
    );
    return rows.slice(first, first + count);
  }

  private mountRail() {
    const theme = this.ctrl.theme;
    for (let i = 0; i < 3; i++) {
      const options: Geometry = {
        ...this.railRect(i),
        nonCapturing: true,
        visible: () => i < this.slots && !!this.cardThreads(this.slots)[i],
      };
      const handle = this.ctrl.tui.showOverlay(
        {
          invalidate() {},
          render: (width) => {
            const row = this.cardThreads(this.slots)[i];
            if (!row || width < 4) return [];
            const sel = row.id === this.ctrl.local.selected;
            const fg = sel ? "accent" : "border";
            const wall = theme.fg(fg, "│");
            const badge = truncateToWidth(
              ` ${badges(this.ctrl, row)} `,
              width - 3,
            );
            const open = sel && this.detail && !this.detail.handle.isHidden();
            const preview = open
              ? "Conversation open"
              : threadPreview(this.ctrl, row);
            return [
              theme.fg(fg, "╭") +
                badge +
                theme.fg(fg, `${"─".repeat(width - 2 - visibleWidth(badge))}╮`),
              `${wall}${pad(` ${sel ? theme.fg("accent", "›") : " "} ${theme.bold(oneLine(row.title))}`, width - 2)}${wall}`,
              `${wall}${pad(theme.fg("muted", preview ? `   ${preview}` : "   Open conversation"), width - 2)}${wall}`,
              theme.fg(fg, `╰${"─".repeat(width - 2)}╯`),
            ];
          },
          handleMouse: (e: TuiMouseEvent) => {
            if (e.button !== "left") return;
            if (e.type === "click") {
              const row = this.cardThreads(this.slots)[i];
              if (row && !this.ctrl.saving) {
                if (row.id !== this.ctrl.local.selected) this.ctrl.select(row);
                this.openDetail();
              }
            }
            return e.type === "click" || e.type === "press"
              ? { handled: true }
              : undefined;
          },
        },
        options,
      );
      this.rail.push({ handle, options });
    }
  }

  openDetail() {
    if (!this.detail) {
      this.expanded = !this.canDock();
      const options: Geometry = { ...this.detailRect(), nonCapturing: true };
      const view = this;
      const sel = this.cardThreads(this.slots).findIndex(
        (t) => t.id === this.ctrl.local.selected,
      );
      const handle = this.ctrl.tui.showOverlay(
        {
          get focused() {
            return view.ctrl.editor.focused;
          },
          set focused(v) {
            view.ctrl.editor.focused = v && !!view.ctrl.editID;
            if (!v) queueMicrotask(() => view.keepMainFocus());
          },
          invalidate: () => this.invalidate(),
          render: (w) =>
            frame(
              this.ctrl.theme,
              this.chat.render(this.ctrl, w - 2, options.maxHeight - 2, false),
              w,
              options.maxHeight,
            ),
          handleInput: (data) => this.ctrl.handleInput(data),
          handleMouse: (e) => {
            if (e.type !== "click" || e.button !== "left") return;
            this.focusDetail();
            return { handled: true };
          },
        },
        options,
      );
      this.detail = { handle, options };
      if (sel >= 0) this.animate(this.railRect(sel));
    }
    this.focusDetail();
    void this.ctrl.loadSelected();
  }

  private focusDetail() {
    const d = this.detail;
    if (!d || d.handle.isFocused()) return;
    if (this.ctrl.tui instanceof TuiAltScreen)
      d.returnFocus = this.ctrl.tui.getFocusedComponent() ?? undefined;
    d.handle.setHidden(false);
    d.handle.focus();
  }

  private keepMainFocus() {
    const d = this.detail;
    if (
      this.ctrl.prompting ||
      !d?.returnFocus ||
      d.handle.isHidden() ||
      !(this.ctrl.tui instanceof TuiAltScreen) ||
      this.ctrl.tui.getFocusedComponent() !== d.returnFocus
    )
      return;
    d.returnFocus = undefined;
    if (this.expanded || !this.canDock()) this.parkDetail();
    else d.handle.unfocus();
  }

  private parkDetail() {
    this.detail?.handle.unfocus();
    this.detail?.handle.setHidden(true);
    void this.ctrl.loadSelected();
  }

  private toggleCardsFocus() {
    if (this.detail?.handle.isFocused()) this.parkDetail();
    else this.openDetail();
  }

  closeDetail() {
    this.ctrl.remember();
    clearInterval(this.animation);
    this.animation = undefined;
    this.detail?.handle.unfocus();
    this.detail?.handle.hide();
    this.detail = undefined;
    void this.ctrl.loadSelected();
    this.ctrl.draw();
  }

  zoom(expanded: boolean) {
    if (!this.detail) return;
    const before = { ...this.detail.options };
    this.expanded = expanded;
    this.animate(before);
  }

  private animate(from: Rect) {
    const d = this.detail;
    if (!d) return;
    clearInterval(this.animation);
    const start = Date.now();
    const tick = () => {
      const target = this.detailRect();
      const t = Math.min(1, (Date.now() - start) / 160);
      const ease = 1 - (1 - t) ** 3;
      for (const k of ["row", "col", "width", "maxHeight"] as const) {
        d.options[k] = Math.round(from[k] + (target[k] - from[k]) * ease);
      }
      if (t === 1) {
        clearInterval(this.animation);
        this.animation = undefined;
      }
      this.ctrl.draw();
    };
    tick();
    this.animation = setInterval(tick, 20);
  }

  private sized() {
    const size = `${this.ctrl.tui.terminal.columns}x${this.ctrl.tui.terminal.rows}`;
    if (size === this.dimensions) return;
    this.dimensions = size;
    this.rail.forEach((c, i) => Object.assign(c.options, this.railRect(i)));
    if (this.detail && !this.animation)
      Object.assign(this.detail.options, this.detailRect());
    if (this.rail.length) this.ctrl.draw();
  }

  invalidate() {
    this.chat.invalidate();
    this.ctrl.editor.invalidate();
  }
  handleInput = (data: string) => this.ctrl.handleInput(data);
  handleMouse(e: TuiMouseEvent) {
    if (e.type !== "click" || e.button !== "left" || e.y !== 0) return;
    this.toggleCardsFocus();
    return { handled: true };
  }

  render(width: number) {
    this.sized();
    const focus = this.detail?.handle.isFocused() ? "Main" : "Cards";
    const title = this.ctrl.theme.fg(
      "accent",
      ` Commentry Cards · F8 ${focus}`,
    );
    const sub = ` ${scopeLabel(this.ctrl)} · ${statusText(this.ctrl) || countsSummary(this.ctrl)}`;
    return [pad(this.ctrl.theme.bold(title), width), pad(sub, width)];
  }

  suspend(overlay: OverlayHandle) {
    this.ctrl.prompting = true;
    const d = this.detail?.handle;
    const handles = [
      overlay,
      ...this.rail.map((c) => c.handle),
      ...(d ? [d] : []),
    ];
    const vis = handles.filter((h) => !h.isHidden());
    const foc = vis.find((h) => h.isFocused());
    for (const h of vis) h.setHidden(true);
    return () => {
      if (this.ctrl.disposed) return;
      for (const h of vis) h.setHidden(false);
      foc?.focus();
      this.ctrl.prompting = false;
    };
  }

  onDispose() {
    this.removeInput();
    this.closeDetail();
    this.rail.forEach((c) => c.handle.hide());
  }
}
