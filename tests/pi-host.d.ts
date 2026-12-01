declare module "typebox" {
  export interface TSchema<T = unknown> {
    readonly _type?: T;
  }

  type Infer<S> = S extends TSchema<infer T> ? T : unknown;

  export const Type: {
    Object<P extends Record<string, TSchema>>(
      properties: P,
    ): TSchema<{ [K in keyof P]: Infer<P[K]> }>;
    Union<T extends readonly TSchema[]>(schemas: T): TSchema<Infer<T[number]>>;
    Literal<T extends string | number | boolean>(value: T): TSchema<T>;
    Record<K extends TSchema<string>, V extends TSchema>(
      key: K,
      value: V,
    ): TSchema<Record<string, Infer<V>>>;
    String(): TSchema<string>;
    Unknown(): TSchema<unknown>;
  };
}

declare module "@earendil-works/pi-tui" {
  export type TuiMouseEvent = {
    type: "click" | "press" | "release" | "move" | "scroll";
    button?: "left" | "middle" | "right";
    x: number;
    y: number;
  };

  export interface Component {
    focused?: boolean;
    invalidate(): void;
    render(width: number): string[];
    handleInput?(data: string): void;
    handleMouse?(event: TuiMouseEvent): { handled?: boolean } | void;
  }

  export type OverlayOptions = {
    row?: number;
    col?: number;
    width?: number | string;
    maxHeight?: number;
    anchor?: string;
    nonCapturing?: boolean;
    visible?: () => boolean;
  };

  export interface OverlayHandle {
    isHidden(): boolean;
    setHidden(hidden: boolean): void;
    isFocused(): boolean;
    focus(): void;
    unfocus(): void;
    hide(): void;
  }

  export class TUI {
    readonly terminal: { readonly columns: number; readonly rows: number };
    requestRender(): void;
    showOverlay(component: Component, options?: OverlayOptions): OverlayHandle;
  }

  export class TuiAltScreen extends TUI {
    getFocusedComponent(): Component | null | undefined;
  }

  export type EditorTheme = {
    borderColor: (text: string) => string;
    selectList: {
      selectedPrefix: (text: string) => string;
      selectedText: (text: string) => string;
      description: (text: string) => string;
      scrollInfo: (text: string) => string;
      noMatch: (text: string) => string;
    };
  };

  export class Editor implements Component {
    focused: boolean;
    onSubmit?: (value: string) => void;
    constructor(tui: TUI, theme: EditorTheme);
    getText(): string;
    setText(value: string): void;
    invalidate(): void;
    render(width: number): string[];
    handleInput(data: string): void;
  }

  export class Markdown {
    constructor(
      text: string,
      paddingX: number,
      paddingY: number,
      theme: unknown,
    );
    render(width: number): string[];
  }

  export function isKeyRelease(data: string): boolean;
  export function isKeyRepeat(data: string): boolean;
  export function matchesKey(data: string, key: string): boolean;
  export function truncateToWidth(
    text: string,
    width: number,
    ellipsis?: string,
    pad?: boolean,
  ): string;
  export function visibleWidth(text: string): number;
}

declare module "@earendil-works/pi-coding-agent" {
  import type {
    Component,
    OverlayHandle,
    OverlayOptions,
    TUI,
  } from "@earendil-works/pi-tui";
  import type { TSchema } from "typebox";

  export type ThemeColor =
    "accent" | "text" | "muted" | "dim" | "warning" | "success" | "border";

  export type ThemeBg = "selectedBg";

  export interface Theme {
    fg(color: ThemeColor, text: string): string;
    bold(text: string): string;
    style(
      text: string,
      options: { fg?: ThemeColor; bg?: ThemeBg; bold?: boolean },
    ): string;
  }

  export function getMarkdownTheme(): unknown;

  export type SessionEntry =
    | { type: "custom"; customType: string; data?: unknown }
    | { type: string; [key: string]: unknown };

  export interface ExtensionContext {
    readonly cwd: string;
    readonly hasUI: boolean;
    readonly mode: string;
    readonly sessionManager: {
      getSessionId(): string;
      getEntries(): readonly SessionEntry[];
    };
    readonly ui: {
      notify(message: string, level?: "info" | "warning" | "error"): void;
      setStatus(key: string, text: string): void;
      confirm(
        title: string,
        message: string,
        options?: { signal?: AbortSignal },
      ): Promise<boolean>;
      select(
        prompt: string,
        choices: string[],
        options?: { signal?: AbortSignal; blockedKind?: string },
      ): Promise<string | undefined>;
      input(
        prompt: string,
        defaultValue?: string,
        options?: { signal?: AbortSignal },
      ): Promise<string | undefined>;
      onTerminalInput(
        handler: (data: string) => { consume?: boolean } | void,
      ): () => void;
      custom<T>(
        factory: (
          tui: TUI,
          theme: Theme,
          keys: unknown,
          done: (value: T) => void,
        ) => Component,
        options?: {
          overlay?: boolean;
          onHandle?: (handle: OverlayHandle) => void;
          overlayOptions?: OverlayOptions;
        },
      ): Promise<T>;
    };
  }

  export interface ExtensionAPI {
    sendUserMessage(
      text: string,
      options?: {
        deliverAs?: "followUp" | "steer";
        expandPromptTemplates?: boolean;
      },
    ): void;
    registerTool<P>(definition: {
      name: string;
      label: string;
      description: string;
      defaultActive?: boolean;
      parameters: TSchema<P>;
      execute(
        id: string,
        params: P,
        signal: AbortSignal | undefined,
        update: unknown,
        ctx: ExtensionContext,
      ): Promise<{
        content: { type: "text"; text: string }[];
        details: Record<string, unknown>;
      }>;
    }): void;
    on(
      event: "session_start",
      handler: (event: unknown, ctx: ExtensionContext) => void | Promise<void>,
    ): void;
    on(
      event: "before_agent_start",
      handler: () => void | {
        message: { customType: string; content: string; display: boolean };
      },
    ): void;
    on(event: "agent_settled", handler: () => void): void;
    on(event: "session_shutdown", handler: () => void | Promise<void>): void;
    getActiveTools(): string[];
    setActiveTools(tools: string[]): void;
    appendEntry(customType: string, data: unknown): void;
    registerCommand(
      name: string,
      definition: {
        description: string;
        handler(args: string, ctx: ExtensionContext): void | Promise<void>;
      },
    ): void;
  }
}
