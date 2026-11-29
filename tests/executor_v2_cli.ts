// Exercise the normal clients against the real app handler and an isolated DB.
import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout } from "node:timers/promises";
import { createAppHandler, hostContext } from "apps/host";
import app from "../integrations/executor/index.ts";
import { database } from "./executor_sql.ts";

assert.equal(process.env.COMMENTRY_TEST_EXECUTOR, "1");
const [command, arg] = process.argv.slice(2);
const path = process.env.COMMENTRY_V2_FIXTURE_DB;
assert.ok(path, "v2 fixture requires its own SQLite filename");

async function executor() {
  const db = database(path, false);
  const dir = new URL("../integrations/executor/migrations/", import.meta.url);
  const files = readdirSync(dir)
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .map((name) => ({
      path: "migrations/" + name,
      content: readFileSync(new URL(name, dir), "utf8"),
    }));
  const dispatch = createAppHandler(app);
  const user = {
    commentryIdentity: [] as {
      id: string;
      provider: string;
      method: string;
      fields: Record<string, never>;
    }[],
  };
  async function invoke(input: unknown) {
    const response = await dispatch(
      new Request("https://executor.invalid/", {
        method: "POST",
        body: JSON.stringify(input),
      }),
      { ...hostContext({ app: {}, user }), storage: db.storage, files },
    );
    const result = await response.json();
    if (!response.ok || !result.ok)
      throw new Error(result.error?.message || JSON.stringify(result));
    return result.value;
  }
  const trace =
    command === "mcp" ? process.env.COMMENTRY_V2_FIXTURE_MCP_TRACE : undefined;
  const call = async (tool: string, input: unknown) => {
    if (trace) appendFileSync(trace, JSON.stringify({ tool, input }) + "\n");
    const gate = process.env.COMMENTRY_V2_FIXTURE_CLAIM_GATE;
    if (command === "mcp" && tool === "v2.requests.claim_batch" && gate) {
      const deadline = Date.now() + 10000;
      while (existsSync(gate) && Date.now() < deadline) await setTimeout(10);
      assert.ok(!existsSync(gate), "test did not release pending claim");
    }
    return invoke({ operation: "call", tool, input });
  };
  function executeCode(source: string) {
    assert.ok(
      source.length <= 65536,
      "Executor program source exceeds its size limit",
    );
    function namespace(route: string): unknown {
      return new Proxy((input: unknown) => call(route, input), {
        get: (_target, property) => namespace(`${route}.${String(property)}`),
      });
    }
    const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
    return new AsyncFunction("tools", source)({
      commentry: { v2: namespace("v2") },
    });
  }
  try {
    db.sql.exec("PRAGMA busy_timeout=4000");
    db.sql.exec("PRAGMA foreign_keys=ON");
    const declaration = await invoke({ operation: "requirements" });
    user.commentryIdentity.push({
      provider: declaration.accounts.user.commentryIdentity.definition,
      id: "acc_00000000000000000000000000000001",
      method: "executor",
      fields: {},
    });
    if (command === "setup") {
      await invoke({ operation: "migrate" });
      const { workspace } = await call("v2.workspaces.create", {
        name: "Fixture workspace",
        actor_name: "Fixture owner",
        key: "fixture workspace",
      });
      const { id: project_id } = await call("v2.projects.create", {
        workspace,
        name: "Fixture project",
        key: "fixture project",
      });
      return { workspace, project_id };
    }
    async function toolCall(path: string, input: unknown) {
      assert.ok(path.startsWith("tools.commentry.v2."));
      try {
        const value = await call(path.slice("tools.commentry.".length), input);
        return { path, ok: true, value };
      } catch (error) {
        return { path, ok: false, error: { message: String(error) } };
      }
    }
    if (command === "mcp") {
      const log = process.env.COMMENTRY_V2_FIXTURE_MCP_LOG;
      if (log) appendFileSync(log, `${process.pid}\n`);
      const lines = createInterface({
        input: process.stdin,
        crlfDelay: Infinity,
      });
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
            if (params.name === "execute")
              value = await executeCode(params.arguments.code);
            else {
              assert.equal(params.name, "call");
              const { path, input } = params.arguments.calls;
              value = await toolCall(path, input);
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
      const pending = JSON.parse(readFileSync(path + ".paused", "utf8"));
      assert.ok(pending);
      writeFileSync(path + ".paused", "null");
      const receipt = await toolCall(
        "tools.commentry.v2.requests.claim_batch",
        pending,
      );
      if (receipt.ok && pending.request_ids.length > 1) {
        await call("v2.requests.cancel", {
          workspace: pending.workspace,
          identity: pending.identity,
          request_id: pending.request_ids[0],
          key: "stale-before-native-submit",
        });
      }
      return receipt;
    }
    const source = readFileSync(0, "utf8");
    if (command === "call") {
      assert.ok(arg);
      return await toolCall(arg, JSON.parse(source));
    }
    assert.equal(command, "execute");
    return await executeCode(source);
  } finally {
    db.close();
  }
}

const claimPath = "tools.commentry.v2.requests.claim_batch";
if (
  process.env.COMMENTRY_V2_FIXTURE_BROWSER === "1" &&
  command === "call" &&
  arg === claimPath
) {
  writeFileSync(path + ".paused", readFileSync(0, "utf8"));
  console.log(
    JSON.stringify({
      status: "approval-required",
      requestId: "fixture-approval",
      approvalUrl: "https://executor.invalid/review",
    }),
  );
} else if (command === "rex") {
  const cwd = process.env.COMMENTRY_V2_FIXTURE_CHECKOUT;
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
  if (action === "agent_list") console.log(JSON.stringify({ agents: [agent] }));
  else {
    assert.equal(target, agent.id);
    if (action === "agent_get") console.log(JSON.stringify(agent));
    else {
      assert.equal(action, "agent_queue");
      writeFileSync(path + ".delivery", text, "utf8");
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
