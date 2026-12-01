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
import { frame, oneLine, padToWidth, type ViewHost } from "./threads.ts";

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

  constructor(private readonly controller: ThreadsController) {
    this.mountRail();
    this.removeInput = controller.dependencies.context.ui.onTerminalInput(
      (data) => {
        if (this.controller.prompting) {
          return;
        }
        this.keepMainFocus();
        if (!matchesKey(data, "f8")) {
          return;
        }
        if (!isKeyRelease(data) && !isKeyRepeat(data)) {
          this.toggleCardsFocus();
        }
        return { consume: true };
      },
    );
    controller.attach(this);
  }

  get showHistory() {
    return Boolean(this.detail && !this.detail.handle.isHidden());
  }

  get hasDetail() {
    return Boolean(this.detail);
  }

  get isExpanded() {
    return this.expanded;
  }

  private get slots() {
    return this.controller.tui.terminal.rows >= 29 ? 3 : 2;
  }

  canDock() {
    return (
      this.controller.tui.terminal.columns >= 92 &&
      this.controller.tui.terminal.rows >= 25
    );
  }

  private railWidth() {
    const columns = this.controller.tui.terminal.columns;
    return Math.min(43, columns - 1, Math.max(24, Math.floor(columns * 0.37)));
  }

  private railRect(slotIndex: number): Rect {
    const width = this.railWidth() - (slotIndex % 2);
    return {
      width,
      col: this.controller.tui.terminal.columns - width - 1,
      row: 2 + slotIndex * 4,
      maxHeight: 4,
    };
  }

  private detailRect(): Rect {
    const { rows, columns } = this.controller.tui.terminal;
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
    return {
      row,
      col: columns - width - 1,
      width,
      maxHeight: rows - row - 1,
    };
  }

  private cardThreads(count: number) {
    const visibleThreads = this.controller.visible;
    const selectedIndex = Math.max(
      0,
      visibleThreads.findIndex(
        (thread) => thread.id === this.controller.local.selected,
      ),
    );
    const startIndex = Math.min(
      Math.max(0, selectedIndex - count + 1),
      Math.max(0, visibleThreads.length - count),
    );
    return visibleThreads.slice(startIndex, startIndex + count);
  }

  private mountRail() {
    const theme = this.controller.theme;
    for (let slotIndex = 0; slotIndex < 3; slotIndex++) {
      const options: Geometry = {
        ...this.railRect(slotIndex),
        nonCapturing: true,
        visible: () =>
          slotIndex < this.slots &&
          Boolean(this.cardThreads(this.slots)[slotIndex]),
      };
      const handle = this.controller.tui.showOverlay(
        {
          invalidate() {},
          render: (width) => {
            const thread = this.cardThreads(this.slots)[slotIndex];
            if (!thread || width < 4) {
              return [];
            }
            const isSelected = thread.id === this.controller.local.selected;
            const borderColor = isSelected ? "accent" : "border";
            const verticalBorder = theme.fg(borderColor, "│");
            const badgeText = truncateToWidth(
              ` ${badges(this.controller, thread)} `,
              width - 3,
            );
            const isDetailOpen =
              isSelected &&
              Boolean(this.detail && !this.detail.handle.isHidden());
            const previewText = isDetailOpen
              ? "Conversation open"
              : threadPreview(this.controller, thread);
            const marker = isSelected ? theme.fg("accent", "›") : " ";
            const topBarWidth = width - 2 - visibleWidth(badgeText);
            return [
              theme.fg(borderColor, "╭") +
                badgeText +
                theme.fg(borderColor, `${"─".repeat(topBarWidth)}╮`),
              `${verticalBorder}${padToWidth(` ${marker} ${theme.bold(oneLine(thread.title))}`, width - 2)}${verticalBorder}`,
              `${verticalBorder}${padToWidth(theme.fg("muted", previewText ? `   ${previewText}` : "   Open conversation"), width - 2)}${verticalBorder}`,
              theme.fg(borderColor, `╰${"─".repeat(width - 2)}╯`),
            ];
          },
          handleMouse: (event: TuiMouseEvent) => {
            if (event.button !== "left") {
              return;
            }
            if (event.type === "click") {
              const thread = this.cardThreads(this.slots)[slotIndex];
              if (thread && !this.controller.saving) {
                if (thread.id !== this.controller.local.selected) {
                  this.controller.select(thread);
                }
                this.openDetail();
              }
            }
            if (event.type === "click" || event.type === "press") {
              return { handled: true };
            }
            return undefined;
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
      const selectedSlotIndex = this.cardThreads(this.slots).findIndex(
        (thread) => thread.id === this.controller.local.selected,
      );
      const handle = this.controller.tui.showOverlay(
        {
          get focused() {
            return view.controller.editor.focused;
          },
          set focused(isFocused) {
            view.controller.editor.focused =
              isFocused && Boolean(view.controller.editingThreadId);
            if (!isFocused) {
              queueMicrotask(() => view.keepMainFocus());
            }
          },
          invalidate: () => this.invalidate(),
          render: (width) =>
            frame(
              this.controller.theme,
              this.chat.render(
                this.controller,
                width - 2,
                options.maxHeight - 2,
                false,
              ),
              width,
              options.maxHeight,
            ),
          handleInput: (data) => this.controller.handleInput(data),
          handleMouse: (event) => {
            if (event.type !== "click" || event.button !== "left") {
              return;
            }
            this.focusDetail();
            return { handled: true };
          },
        },
        options,
      );
      this.detail = { handle, options };
      if (selectedSlotIndex >= 0) {
        this.animate(this.railRect(selectedSlotIndex));
      }
    }
    this.focusDetail();
    void this.controller.loadSelected();
  }

  private focusDetail() {
    const detail = this.detail;
    if (!detail || detail.handle.isFocused()) {
      return;
    }
    if (this.controller.tui instanceof TuiAltScreen) {
      detail.returnFocus =
        this.controller.tui.getFocusedComponent() ?? undefined;
    }
    detail.handle.setHidden(false);
    detail.handle.focus();
  }

  private keepMainFocus() {
    const detail = this.detail;
    if (
      this.controller.prompting ||
      !detail?.returnFocus ||
      detail.handle.isHidden() ||
      !(this.controller.tui instanceof TuiAltScreen) ||
      this.controller.tui.getFocusedComponent() !== detail.returnFocus
    ) {
      return;
    }
    detail.returnFocus = undefined;
    if (this.expanded || !this.canDock()) {
      this.parkDetail();
    } else {
      detail.handle.unfocus();
    }
  }

  private parkDetail() {
    this.detail?.handle.unfocus();
    this.detail?.handle.setHidden(true);
    void this.controller.loadSelected();
  }

  private toggleCardsFocus() {
    if (this.detail?.handle.isFocused()) {
      this.parkDetail();
    } else {
      this.openDetail();
    }
  }

  closeDetail() {
    this.controller.remember();
    clearInterval(this.animation);
    this.animation = undefined;
    this.detail?.handle.unfocus();
    this.detail?.handle.hide();
    this.detail = undefined;
    void this.controller.loadSelected();
    this.controller.draw();
  }

  zoom(expanded: boolean) {
    if (!this.detail) {
      return;
    }
    const before = { ...this.detail.options };
    this.expanded = expanded;
    this.animate(before);
  }

  private animate(from: Rect) {
    const detail = this.detail;
    if (!detail) {
      return;
    }
    clearInterval(this.animation);
    const startTime = Date.now();
    const tick = () => {
      const target = this.detailRect();
      const progress = Math.min(1, (Date.now() - startTime) / 160);
      const easedProgress = 1 - (1 - progress) ** 3;
      for (const field of ["row", "col", "width", "maxHeight"] as const) {
        detail.options[field] = Math.round(
          from[field] + (target[field] - from[field]) * easedProgress,
        );
      }
      if (progress === 1) {
        clearInterval(this.animation);
        this.animation = undefined;
      }
      this.controller.draw();
    };
    tick();
    this.animation = setInterval(tick, 20);
  }

  private syncTerminalSize() {
    const size = `${this.controller.tui.terminal.columns}x${this.controller.tui.terminal.rows}`;
    if (size === this.dimensions) {
      return;
    }
    this.dimensions = size;
    this.rail.forEach((card, slotIndex) => {
      Object.assign(card.options, this.railRect(slotIndex));
    });
    if (this.detail && !this.animation) {
      Object.assign(this.detail.options, this.detailRect());
    }
    if (this.rail.length) {
      this.controller.draw();
    }
  }

  invalidate() {
    this.chat.invalidate();
    this.controller.editor.invalidate();
  }

  handleInput = (data: string) => {
    this.controller.handleInput(data);
  };

  handleMouse(event: TuiMouseEvent) {
    if (event.type !== "click" || event.button !== "left" || event.y !== 0) {
      return;
    }
    this.toggleCardsFocus();
    return { handled: true };
  }

  render(width: number) {
    this.syncTerminalSize();
    const focusTarget = this.detail?.handle.isFocused() ? "Main" : "Cards";
    const title = this.controller.theme.fg(
      "accent",
      ` Commentry Cards · F8 ${focusTarget}`,
    );
    const subtitle = ` ${scopeLabel(this.controller)} · ${statusText(this.controller) || countsSummary(this.controller)}`;
    return [
      padToWidth(this.controller.theme.bold(title), width),
      padToWidth(subtitle, width),
    ];
  }

  suspend(overlay: OverlayHandle) {
    this.controller.prompting = true;
    const detailHandle = this.detail?.handle;
    const handles = [
      overlay,
      ...this.rail.map((card) => card.handle),
      ...(detailHandle ? [detailHandle] : []),
    ];
    const visibleHandles = handles.filter((handle) => !handle.isHidden());
    const focusedHandle = visibleHandles.find((handle) => handle.isFocused());
    for (const handle of visibleHandles) {
      handle.setHidden(true);
    }
    return () => {
      if (this.controller.disposed) {
        return;
      }
      for (const handle of visibleHandles) {
        handle.setHidden(false);
      }
      focusedHandle?.focus();
      this.controller.prompting = false;
    };
  }

  onDispose() {
    this.removeInput();
    this.closeDetail();
    for (const card of this.rail) {
      card.handle.hide();
    }
  }
}
