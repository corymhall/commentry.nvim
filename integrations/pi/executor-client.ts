import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export type ExecutorTool =
  `inbox.${string}` | `threads.${string}` | `deliveries.${string}`;
export type ExecutorCall = <T>(
  tool: ExecutorTool,
  input: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<T>;
export type ExecutorAnswer = {
  action: "accept" | "decline" | "cancel";
  content?: Record<string, string | number | boolean | string[]>;
};
export type ExecutorPrompt = {
  kind: "approval" | "input";
  message: string;
  fields: string[];
  approvalUrl?: string;
};
type Ask = (
  prompt: ExecutorPrompt,
  signal: AbortSignal,
) => Promise<ExecutorAnswer>;
type Packet = {
  id?: number;
  result?: unknown;
  error?: string;
  prompt_id?: number;
  prompt?: ExecutorPrompt;
  dismiss?: boolean;
};
type Peer = {
  child: ChildProcessWithoutNullStreams;
  exited: Promise<void>;
  pending: Map<number, (error?: Error, result?: unknown) => void>;
  prompts: Map<number, AbortController>;
};
const recovery = "Inspect the inbox before retrying a write.";

// This is the local stdio protocol, not MCP. The Go helper owns Executor's
// wire protocol, result decoding and approval/resume state.
export class ExecutorClient {
  private peer?: Peer;
  private closed = false;
  private nextRequestId = 0;
  private readonly cwd: string;
  private readonly ask: Ask;
  private readonly command: string;

  constructor(cwd: string, ask: Ask, command: string) {
    this.cwd = cwd;
    this.ask = ask;
    this.command = command;
  }

  private start(): Peer {
    const child = spawn(this.command, ["executor-client"], { cwd: this.cwd });
    const peer: Peer = {
      child,
      exited: new Promise((resolve) => child.once("close", () => resolve())),
      pending: new Map(),
      prompts: new Map(),
    };
    let tail = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (this.peer !== peer) return;
      const lines = (tail + chunk).split("\n");
      tail = lines.pop()!;
      try {
        if (tail.length > 16 * 1024 * 1024) throw new Error("Oversized frame");
        for (const line of lines)
          this.receive(peer, JSON.parse(line) as Packet);
      } catch {
        this.disconnect(
          peer,
          new Error(`Invalid Commentry client response. ${recovery}`),
        );
      }
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-4096);
    });
    const failed = (error?: Error) => {
      const detail = error?.message || stderr.trim();
      this.disconnect(
        peer,
        new Error(
          `Commentry client disconnected. ${recovery}${detail ? ` ${detail}` : ""}`,
        ),
      );
    };
    child.once("error", failed);
    child.stdin.on("error", failed);
    child.stdout.on("error", failed);
    child.once("close", () => failed());
    this.peer = peer;
    return peer;
  }

  private receive(peer: Peer, packet: Packet) {
    if (typeof packet.id === "number") {
      if (packet.error) {
        peer.pending.get(packet.id)?.(new Error(packet.error));
      } else if (Object.hasOwn(packet, "result")) {
        peer.pending.get(packet.id)?.(undefined, packet.result);
      } else {
        throw new Error("Invalid result");
      }
      return;
    }
    const promptId = packet.prompt_id;
    if (typeof promptId !== "number") {
      throw new Error("Invalid message");
    }
    if (packet.dismiss) {
      peer.prompts.get(promptId)?.abort();
      return;
    }
    if (!packet.prompt) {
      throw new Error("Missing prompt");
    }
    const promptAbort = new AbortController();
    peer.prompts.set(promptId, promptAbort);
    const sendAnswer = (decision: ExecutorAnswer) => {
      if (this.peer === peer && !promptAbort.signal.aborted) {
        peer.child.stdin.write(
          JSON.stringify({
            method: "answer",
            prompt_id: promptId,
            answer: decision,
          }) + "\n",
        );
      }
    };
    void Promise.resolve()
      .then(() => this.ask(packet.prompt!, promptAbort.signal))
      .then(sendAnswer, () => sendAnswer({ action: "cancel" }))
      .finally(() => peer.prompts.delete(promptId));
  }

  private disconnect(peer: Peer, error: Error) {
    if (this.peer !== peer) return;
    this.peer = undefined;
    for (const finish of peer.pending.values()) finish(error);
    for (const abort of peer.prompts.values()) abort.abort();
    peer.child.stdin.end();
    const terminate = setTimeout(() => peer.child.kill("SIGTERM"), 1500);
    const kill = setTimeout(() => peer.child.kill("SIGKILL"), 3000);
    void peer.exited.then(() => {
      clearTimeout(terminate);
      clearTimeout(kill);
    });
  }

  private async request<T>(params: object, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    if (this.closed) throw new Error("Commentry client is closed");
    const peer = this.peer ?? this.start();
    const id = ++this.nextRequestId;
    const request = JSON.stringify({ ...params, id }) + "\n";
    return new Promise<T>((resolve, reject) => {
      const finish = (error?: Error, result?: unknown) => {
        if (!peer.pending.delete(id)) return;
        signal?.removeEventListener("abort", abort);
        if (error) reject(error);
        else resolve(result as T);
      };
      const abort = () => {
        finish(signal?.reason ?? new Error("Commentry request cancelled"));
        if (peer === this.peer)
          peer.child.stdin.write(
            JSON.stringify({ method: "cancel", id }) + "\n",
          );
      };
      peer.pending.set(id, finish);
      signal?.addEventListener("abort", abort, { once: true });
      peer.child.stdin.write(request);
    });
  }

  readonly call: ExecutorCall = <T>(
    tool: ExecutorTool,
    input: Record<string, unknown>,
    signal?: AbortSignal,
  ) => this.request<T>({ method: "call", tool, input }, signal);

  async close() {
    this.closed = true;
    const peer = this.peer;
    if (peer) {
      this.disconnect(peer, new Error(`Commentry client closed. ${recovery}`));
      await peer.exited;
    }
  }
}

export async function promptExecutor(
  ctx: ExtensionContext,
  prompt: ExecutorPrompt,
  signal: AbortSignal,
): Promise<ExecutorAnswer> {
  if (signal.aborted) return { action: "cancel" };
  if (prompt.approvalUrl) {
    const confirmed = await ctx.ui.confirm(
      "Executor browser review",
      `${prompt.message}\n${prompt.approvalUrl}\nContinue after responding in the browser.`,
      { signal },
    );
    return { action: confirmed ? "accept" : "cancel" };
  }
  if (prompt.kind === "approval") {
    const choice = await ctx.ui.select(prompt.message, ["Decline", "Approve"], {
      signal,
      blockedKind: "permission",
    });
    if (choice === "Approve") {
      return { action: "accept" };
    }
    if (choice === "Decline") {
      return { action: "decline" };
    }
    return { action: "cancel" };
  }
  const fields = prompt.fields.length ? ` (${prompt.fields.join(", ")})` : "";
  for (;;) {
    const text = await ctx.ui.input(
      `${prompt.message}\nEnter a JSON object${fields}:`,
      "{}",
      { signal },
    );
    if (text === undefined) {
      return { action: "cancel" };
    }
    try {
      const content = JSON.parse(text) as ExecutorAnswer["content"];
      const valid =
        content &&
        typeof content === "object" &&
        !Array.isArray(content) &&
        Object.values(content).every(
          (value) =>
            ["string", "number", "boolean"].includes(typeof value) ||
            (Array.isArray(value) &&
              value.every((item) => typeof item === "string")),
        );
      if (valid) {
        return { action: "accept", content };
      }
    } catch {
      /* JSON object required. */
    }
    ctx.ui.notify(
      "Enter a JSON object with scalar values or lists of strings.",
      "warning",
    );
  }
}
