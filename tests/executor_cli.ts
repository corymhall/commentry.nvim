// Exercise local clients against the real Executor app handler and an isolated DB.
import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout } from "node:timers/promises";
import { createAppHandler, hostContext } from "apps/host";
import app from "../integrations/executor/index.ts";
import { database } from "./executor_sql.ts";

assert.equal(process.env.COMMENTRY_TEST_EXECUTOR, "1");
const [command, arg, ...flags] = process.argv.slice(2);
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
  mkdirSync(dirname(path), { recursive: true });
  const db = database(path);
  const dir = new URL("../integrations/executor/migrations/", import.meta.url);
  const files = readdirSync(dir)
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .map((name) => ({
      path: "migrations/" + name,
      content: readFileSync(new URL(name, dir), "utf8"),
    }));
  const dispatch = createAppHandler(app);
  async function invoke(input: unknown) {
    const response = await dispatch(
      new Request("https://executor.invalid/", {
        method: "POST",
        body: JSON.stringify(input),
      }),
      { ...hostContext({ app: {}, user: {} }), storage: db.storage, files },
    );
    const result = await response.json();
    if (!response.ok || !result.ok) {
      throw new Error(result.error?.message || JSON.stringify(result));
    }
    return result.value;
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
    return invoke({ operation: "call", tool, input });
  };
  try {
    db.sql.exec("PRAGMA busy_timeout=4000");
    db.sql.exec("PRAGMA foreign_keys=ON");
    if (
      command === "setup" ||
      !db.sql
        .exec("SELECT name FROM sqlite_master WHERE name='projects'")
        .toArray().length
    ) {
      await invoke({ operation: "migrate" });
    }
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
          error: { message: String(error) },
        };
      }
    }
    if (command === "mcp") {
      const log = process.env.COMMENTRY_FIXTURE_MCP_LOG;
      if (log) appendFileSync(log, `${process.pid}\n`);
      const lines = createInterface({
        input: process.stdin,
        crlfDelay: Infinity,
      });
      const approval = process.env.COMMENTRY_FIXTURE_MCP_APPROVAL;
      let paused: { path: string; input: unknown } | undefined;
      let ready = false;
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
              assert.equal(params.arguments.requestId, "fixture-mcp-approval");
              assert.deepEqual(params.arguments.response, { action: "accept" });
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
                process.exit(0);
              }
            }
            execution = { ok: true, value };
          } catch (error) {
            execution = { ok: false, error: { message: String(error) } };
          }
          result = {
            content: [],
            structuredContent: { status: "completed", execution },
          };
        }
        console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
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
    assert.equal(process.argv[4], "--input-file");
    assert.equal(process.argv[5], "-");
    assert.ok(arg);
    return await toolCall(arg, JSON.parse(readFileSync(0, "utf8")));
  } finally {
    db.close();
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
  const action = process.argv[5];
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
        execution: { ok: false, error: { message: String(error) } },
      }),
    );
  }
}
