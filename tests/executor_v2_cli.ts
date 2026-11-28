// Exercise the normal clients against the real app handler and an isolated DB.
import assert from "node:assert/strict";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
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
  const call = (tool: string, input: unknown) =>
    invoke({ operation: "call", tool, input });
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
    const source = readFileSync(0, "utf8");
    if (command === "call") {
      assert.ok(arg?.startsWith("tools.commentry.v2."));
      const input = JSON.parse(source);
      try {
        const value = await call(arg.slice("tools.commentry.".length), input);
        return { path: arg, ok: true, value };
      } catch (error) {
        return { path: arg, ok: false, error: { message: String(error) } };
      }
    }
    assert.equal(command, "execute");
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
    return await new AsyncFunction("tools", source)({
      commentry: { v2: namespace("v2") },
    });
  } finally {
    db.close();
  }
}

if (command === "rex") {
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
