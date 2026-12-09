// Exercise local clients against the real Executor V2 app handler and an isolated DB.
import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout } from "node:timers/promises";
import * as Testing from "apps/testing";
import { Effect, Exit, Scope } from "effect";
import { TestClock } from "effect/testing";
import { app } from "../integrations/executor/index.ts";

assert.equal(process.env.COMMENTRY_TEST_EXECUTOR, "1");

function parseArgs(argv: readonly string[]) {
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "--host") {
      const next = argv[i + 1];
      assert.ok(next && !next.startsWith("--"), "--host requires an origin");
      i++;
      continue;
    }
    if (token.startsWith("--host=")) {
      const host = token.slice("--host=".length);
      assert.ok(host, "--host requires an origin");
      continue;
    }
    positional.push(token);
  }
  return positional;
}

const positional = parseArgs(process.argv.slice(2));
const [command, arg, ...flags] = positional;
const directory = process.env.COMMENTRY_INBOX_DIR;
const path =
  process.env.COMMENTRY_FIXTURE_DB ||
  (directory && join(directory, "executor.sqlite3"));
assert.ok(path, "Executor fixture requires an isolated inbox or database path");
const approvalMode = process.env.COMMENTRY_FIXTURE_BROWSER;
const cliTrace = process.env.COMMENTRY_FIXTURE_CLI_TRACE;
if (cliTrace && (command === "call" || command === "resume")) {
  appendFileSync(cliTrace, JSON.stringify({ command, arg, flags }) + "\n");
}

async function executor() {
  mkdirSync(dirname(path!), { recursive: true });
  const scope = Scope.makeUnsafe();
  let testApp: Testing.TestApp;
  try {
    testApp = await Effect.runPromise(
      Testing.make(app, {
        database: path!,
        migrations: new URL(
          "../integrations/executor/migrations",
          import.meta.url,
        ),
        print: "none",
      }).pipe(
        Effect.provide(TestClock.layer()),
        Effect.provideService(Scope.Scope, scope),
      ),
    );
  } catch (error) {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    throw error;
  }

  const trace =
    command === "mcp" ? process.env.COMMENTRY_FIXTURE_MCP_TRACE : undefined;

  const call = async (tool: string, input: unknown) => {
    if (trace) appendFileSync(trace, JSON.stringify({ tool, input }) + "\n");
    const gate = process.env.COMMENTRY_FIXTURE_SEND_GATE;
    if (command === "mcp" && tool === "deliveries.send" && gate) {
      const deadline = Date.now() + 10000;
      while (existsSync(gate) && Date.now() < deadline) await setTimeout(10);
      assert.ok(!existsSync(gate), "test did not release pending send gate");
    }
    const result = await Effect.runPromise(
      testApp.callTool(tool, (input ?? {}) as Record<string, unknown>, {
        as: "test-owner",
      }),
    );
    if (result.isError) {
      throw new Error(result.text || "tool failed");
    }
    return result.structured;
  };

  try {
    await Effect.runPromise(
      testApp.sql.unsafe("PRAGMA foreign_keys=ON").pipe(Effect.asVoid),
    );
    if (command === "setup") return { ok: true };

    async function toolCall(toolPath: string, input: unknown) {
      assert.ok(toolPath.startsWith("tools.commentry."));
      try {
        const value = await call(
          toolPath.slice("tools.commentry.".length),
          input,
        );
        return { path: toolPath, ok: true, value };
      } catch (error) {
        return {
          path: toolPath,
          ok: false,
          error: {
            message: error instanceof Error ? error.message : String(error),
          },
        };
      }
    }

    if (command === "mcp") {
      assert.deepEqual(
        positional.slice(1),
        [],
        `unexpected mcp args: ${positional.slice(1).join(" ")}`,
      );
      const log = process.env.COMMENTRY_FIXTURE_MCP_LOG;
      if (log) appendFileSync(log, `${process.pid}\n`);
      const lines = createInterface({
        input: process.stdin,
        crlfDelay: Infinity,
      });
      const onSignal = () => {
        lines.close();
      };
      process.on("SIGTERM", onSignal);
      process.on("SIGINT", onSignal);
      const approval = process.env.COMMENTRY_FIXTURE_MCP_APPROVAL;
      let paused: { path: string; input: unknown } | undefined;
      let ready = false;
      try {
        for await (const line of lines) {
          const { id, method, params } = JSON.parse(line);
          if (method === "notifications/initialized") ready = true;
          if (id === undefined) continue;
          let result;
          if (method === "initialize") {
            result = {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: "fixture", version: "1" },
            };
          } else {
            assert.ok(ready);
            assert.equal(method, "tools/call");
            let execution;
            try {
              let value;
              if (params.name === "resume") {
                assert.ok(approval && paused);
                assert.equal(
                  params.arguments.requestId,
                  "fixture-mcp-approval",
                );
                assert.deepEqual(params.arguments.response, {
                  action: "accept",
                });
                writeFileSync(approval + ".accepted", "");
                value = await toolCall(paused.path, paused.input);
                paused = undefined;
              } else {
                assert.equal(params.name, "call");
                const { path: toolPath, input } = params.arguments.calls;
                if (
                  approval &&
                  existsSync(approval) &&
                  toolPath === "tools.commentry.inbox.sync"
                ) {
                  assert.equal(paused, undefined);
                  unlinkSync(approval);
                  paused = { path: toolPath, input };
                  console.log(
                    JSON.stringify({
                      jsonrpc: "2.0",
                      id,
                      result: {
                        content: [],
                        structuredContent: {
                          status: "approval-required",
                          requestId: "fixture-mcp-approval",
                          elicitation: { message: "Approve fixture read?" },
                        },
                      },
                    }),
                  );
                  continue;
                }
                value = await toolCall(toolPath, input);
                const lost = process.env.COMMENTRY_FIXTURE_LOSE_SEND_REPLY;
                if (
                  lost &&
                  !existsSync(lost) &&
                  toolPath === "tools.commentry.deliveries.send" &&
                  value.ok
                ) {
                  // Handler already committed; close before returning its receipt.
                  writeFileSync(lost, JSON.stringify(value.value));
                  lines.close();
                  return;
                }
              }
              execution = { ok: true, value };
            } catch (error) {
              execution = {
                ok: false,
                error: {
                  message:
                    error instanceof Error ? error.message : String(error),
                },
              };
            }
            result = {
              content: [],
              structuredContent: { status: "completed", execution },
            };
          }
          console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
        }
      } finally {
        process.off("SIGTERM", onSignal);
        process.off("SIGINT", onSignal);
      }
      return;
    }

    if (command === "resume") {
      assert.equal(arg, "fixture-approval");
      assert.deepEqual(
        flags,
        approvalMode === "form" ? ["--action", "accept"] : [],
      );
      const pending = JSON.parse(readFileSync(path + ".paused", "utf8"));
      assert.ok(pending);
      writeFileSync(path + ".paused", "null");
      return await toolCall("tools.commentry.deliveries.send", pending);
    }

    assert.equal(command, "call");
    assert.equal(positional[2], "--input-file");
    assert.equal(positional[3], "-");
    assert.ok(arg);
    return await toolCall(arg, JSON.parse(readFileSync(0, "utf8")));
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
}

const sendPath = "tools.commentry.deliveries.send";
if (command === "whoami") {
  const mode =
    approvalMode === "1"
      ? "browser"
      : approvalMode === "form"
        ? "prompt"
        : "automatic";
  console.log(JSON.stringify({ mode }));
} else if (
  (approvalMode === "1" || approvalMode === "form") &&
  command === "call" &&
  arg === sendPath
) {
  writeFileSync(path + ".paused", readFileSync(0, "utf8"));
  console.log(
    JSON.stringify({
      status: "approval-required",
      requestId: "fixture-approval",
      ...(approvalMode === "1"
        ? { approvalUrl: "https://executor.invalid/review" }
        : {}),
    }),
  );
} else if (command === "rex") {
  const cwd = process.env.COMMENTRY_FIXTURE_CHECKOUT;
  const { target, text } = JSON.parse(readFileSync(0, "utf8"));
  const agent = {
    id: "fixture/session/123",
    session: "fixture",
    block: "session",
    harness: "codex",
    state: "idle",
    cwd,
  };
  const action = positional[3];
  if (action === "agent_list") {
    console.log(JSON.stringify({ agents: [agent] }));
  } else {
    assert.equal(target, agent.id);
    if (action === "agent_get") console.log(JSON.stringify(agent));
    else {
      assert.equal(action, "agent_queue");
      appendFileSync(path + ".delivery", text + "\n", "utf8");
      console.log(JSON.stringify({ target, mode: "queue", submitted: true }));
    }
  }
} else if (command === "mcp") {
  await executor();
} else {
  try {
    const value = await executor();
    console.log(
      JSON.stringify({ status: "completed", execution: { ok: true, value } }),
    );
  } catch (error) {
    console.log(
      JSON.stringify({
        status: "completed",
        execution: {
          ok: false,
          error: {
            message: error instanceof Error ? error.message : String(error),
          },
        },
      }),
    );
  }
}
