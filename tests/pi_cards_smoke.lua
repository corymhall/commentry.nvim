-- Drive stock Pi through a real PTY without a model or a user inbox.
local repo = assert(vim.uv.cwd())
local root = vim.fn.tempname()
vim.fn.mkdir(root, "p")
root = assert(vim.uv.fs_realpath(root))
local job

local function run()
  local main_log = root .. "/main.log"
  local deliveries = root .. "/deliveries.log"
  local mcp_log = root .. "/mcp.log"
  local trace = root .. "/mcp.trace"
  local send_gate = root .. "/hold-send"
  local approval = root .. "/mcp-approval"
  local settle_file = root .. "/settle.json"
  local settle_prompt = "Finish the isolated thread"
  local settled_reply = "Reply from the settled turn"
  local binary = repo .. "/bin/commentry"
  local executor = repo .. "/tests/fixtures/executor"
  local env = {
    PATH = repo .. "/tests/fixtures:" .. vim.env.PATH,
    PI_CODING_AGENT_DIR = root .. "/pi",
    COMMENTRY_TEST_EXECUTOR = "1",
    COMMENTRY_EXECUTOR_HOST = "",
    EXECUTOR_HOST = "",
    COMMENTRY_EXECUTABLE = binary,
    COMMENTRY_INBOX_DIR = root .. "/runtime",
    COMMENTRY_FIXTURE_DB = root .. "/workspace.sqlite",
    COMMENTRY_FIXTURE_MCP_LOG = mcp_log,
    COMMENTRY_FIXTURE_MCP_TRACE = trace,
    COMMENTRY_FIXTURE_SEND_GATE = send_gate,
    COMMENTRY_FIXTURE_MCP_APPROVAL = approval,
    XDG_STATE_HOME = root .. "/state",
    NVIM_APPNAME = "nvim",
    REX_SESSION = "",
    REX_BLOCK = "",
  }
  local function fixture(args, input)
    local argv = vim.list_extend({ executor }, args)
    if input then
      vim.list_extend(argv, { "--input-file", "-" })
    end
    local outcome = vim
      .system(argv, {
        cwd = root,
        env = env,
        stdin = input and vim.json.encode(input),
        text = true,
      })
      :wait(10000)
    assert(outcome.code == 0, outcome.stderr)
    local reply = vim.json.decode(outcome.stdout).execution
    assert(reply.ok, vim.inspect(reply.error))
    return reply.value
  end
  local function cli(args)
    local outcome = vim
      .system(vim.list_extend({ binary }, args), {
        cwd = root,
        env = env,
        text = true,
      })
      :wait(10000)
    assert(outcome.code == 0, outcome.stderr .. outcome.stdout)
    local reply = vim.json.decode(outcome.stdout)
    assert(reply.ok, vim.inspect(reply.error))
    return reply.result
  end
  fixture({ "setup" })
  local scope = cli({ "scope", "--project", root })
  local function api(route, input)
    local result = fixture({ "call", "tools.commentry." .. route }, input)
    assert(result.ok, vim.inspect(result.error))
    return result.value
  end

  local ids = {}
  for _, row in ipairs({
    { "Alpha Card", "Review the alpha plan" },
    { "Beta Card", "**Review the beta plan**\n\n- Confirm the dependencies." },
  }) do
    local created = api("threads.create", {
      checkout = scope.checkout,
      key = row[1],
      title = row[1],
      body = row[2],
    })
    ids[row[1]] = created.thread.id
  end

  local helper = root .. "/capture-main.ts"
  local capture = [[import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
export default function (pi) {
  pi.registerProvider("commentry-smoke", {
    api: "commentry-smoke", apiKey: "offline", baseUrl: "http://127.0.0.1:1",
    models: [{ id: "fixture", name: "Fixture", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 26000, maxTokens: 2000 }],
    streamSimple(model) {
      const stream = createAssistantMessageEventStream();
      const message = { role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop", timestamp: Date.now() };
      stream.push({ type: "done", reason: "stop", message });
      stream.end(message);
      return stream;
    },
  });
  pi.on("input", (event) => {
    if (event.source === "extension" && event.text.startsWith("COMMENTRY_BATCH\n")) {
      appendFileSync(]] .. vim.json.encode(deliveries) .. [[, event.text.split("\n").at(-1) + "\n");
      return { action: "handled" };
    }
    if (event.source !== "interactive" || event.text === ]] .. vim.json.encode(settle_prompt) .. [[) return;
    appendFileSync(]] .. vim.json.encode(main_log) .. [[, event.text + "\n");
    return { action: "handled" };
  });
  pi.on("agent_before_settle", () => {
    const input = readFileSync(]] .. vim.json.encode(settle_file) .. [[, "utf8");
    const raw = execFileSync(]] .. vim.json.encode(executor) .. [[, ["call", "tools.commentry.deliveries.finish", "--input-file", "-"], { encoding: "utf8", input });
    const reply = JSON.parse(raw);
    if (!reply.execution?.ok || !reply.execution?.value?.ok) throw new Error(raw);
  });
}]]
  vim.fn.writefile(vim.split(capture, "\n", { plain = true }), helper)
  vim.o.columns, vim.o.lines = 124, 38
  job = vim.fn.termopen({
    "pi",
    "--offline",
    "--no-session",
    "--no-extensions",
    "--no-mcp",
    "--no-skills",
    "--no-context-files",
    "--no-prompt-templates",
    "--tui-mode",
    "fullscreen",
    "--model",
    "fixture",
    "--provider",
    "commentry-smoke",
    "-e",
    repo .. "/integrations/pi/index.ts",
    "-e",
    helper,
  }, { cwd = root, env = env })
  assert(job > 0, "Could not start Pi")
  assert(vim.fn.jobresize(job, 124, 36) == 1, "Could not size Pi's terminal")
  local buf = vim.api.nvim_get_current_buf()
  vim.bo[buf].scrollback = 1
  local function lines()
    return vim.api.nvim_buf_get_lines(buf, 0, -1, false)
  end
  local function column(needle)
    for row, line in ipairs(lines()) do
      local byte = line:find(needle, 1, true)
      if byte then
        return vim.fn.strdisplaywidth(line:sub(1, byte - 1)) + 1, row
      end
    end
  end
  local function wait(label, condition)
    assert(vim.wait(8000, condition, 30), label .. "\n" .. table.concat(lines(), "\n"))
  end
  local function visible(needle)
    wait("Expected Pi to show: " .. needle, function()
      return column(needle) ~= nil
    end)
  end
  local function send(text)
    assert(vim.fn.chansend(job, text) > 0)
  end
  local function click(text, offset)
    local x, y = column(text)
    assert(x and y, "Cannot click: " .. text)
    local mouse = ("\027[<0;%d;%d"):format(x + (offset or 0), y)
    return mouse .. "M" .. mouse .. "m"
  end
  local function calls(route, poll)
    local count = 0
    for _, line in ipairs(vim.fn.readfile(trace)) do
      local entry = vim.json.decode(line)
      if entry.tool == route and (poll == nil or (type(entry.input.after) == "number") == poll) then
        count = count + 1
      end
    end
    return count
  end
  local function submitted(text)
    wait("Expected Main to submit: " .. text, function()
      if not vim.uv.fs_stat(main_log) then
        return false
      end
      local prompts = vim.fn.readfile(main_log)
      return prompts[#prompts] == text
    end)
  end

  local f8, esc = "\027[19~", "\027"
  visible("Commentry: tools only")
  send("/threads cards\r")
  visible("Alpha Card")
  visible("Beta Card")
  local main_draft = "A Main draft to retain"
  send(main_draft)
  visible(main_draft)
  send(click("Alpha Card"))
  visible("Review the alpha plan")
  local midpoint = vim.o.columns / 2
  send("r")
  visible("Enter save")
  local reply_draft = "A reply draft to retain"
  send(reply_draft)
  visible(reply_draft)

  send(click(main_draft, #main_draft) .. " after click\r")
  submitted(main_draft .. " after click")
  visible(reply_draft)
  visible("F8 Cards")
  send(click(reply_draft, #reply_draft) .. " again")
  reply_draft = reply_draft .. " again"
  visible(reply_draft)
  visible("F8 Main")

  send(f8)
  visible("F8 Cards")
  assert(column("Alpha Card") and column("Beta Card"), "Parking hid the cards")
  send("Main after F8\r")
  submitted("Main after F8")
  send(f8)
  visible("F8 Main")
  visible(reply_draft)
  send(esc)
  visible("Draft: " .. reply_draft)
  send("z")
  local function expanded()
    return (column("Review the alpha plan") or midpoint) < midpoint
  end
  wait("Expected the detail to expand", expanded)
  send(click("F8 Main") .. "Main after clicking the header\r")
  submitted("Main after clicking the header")
  visible("F8 Cards")
  send(f8)
  wait("Expected the detail to reopen expanded", expanded)
  send(esc)
  wait("Expected Escape to dock the detail", function()
    return (column("Review the alpha plan") or midpoint) > midpoint
  end)
  send(esc)
  visible("F8 Cards")
  send("Main after Escape\r")
  submitted("Main after Escape")

  local lists, histories = calls("inbox.sync", false), calls("inbox.thread")
  send(click("Beta Card"))
  visible("Review the beta plan")
  visible("Confirm the dependencies.")
  assert(not column("**Review the beta plan**"), "The conversation did not render Markdown")
  assert(calls("inbox.sync", false) == lists, "Opening a known thread reloaded the catalog")
  assert(calls("inbox.thread") == histories + 1, "Uncached navigation did not fetch just its history")
  visible("Alpha Card")
  send(click("Alpha Card"))
  visible("Review the alpha plan")
  assert(not vim.wait(250, function()
    return calls("inbox.sync", false) ~= lists or calls("inbox.thread") ~= histories + 1
  end, 20), "Returning to a cached thread issued another read")
  send(f8)
  visible("F8 Cards")
  visible("You: Review the alpha plan")
  send("/threads close\r")
  wait("Expected /threads close to hide Cards", function()
    return not column("Commentry Cards")
  end)
  send(f8 .. "Main after close\r")
  submitted("Main after close")

  send("/threads cards\r")
  visible("Alpha Card")
  send(settle_prompt)
  visible(settle_prompt)
  send(f8)
  visible("Draft: " .. reply_draft)
  send("r\r")
  visible("Saved and ready to send")

  local sent = api("deliveries.send", {
    key = "settle-send",
    thread_id = ids["Alpha Card"],
    mode = "queue",
    target_session = "smoke-session",
  })
  local settle_item = sent.items[1]
  local finish = {
    key = "settle-finish",
    delivery_id = settle_item.delivery_id,
    generation = settle_item.generation,
    body = settled_reply,
    harness = "pi",
  }
  vim.fn.writefile({ vim.json.encode(finish) }, settle_file)
  send("f")
  visible("Sent")
  send(click(settle_prompt, #settle_prompt) .. "\r")
  visible(settled_reply)
  send("/threads close\r")
  wait("Expected /threads close after settling", function()
    return not column("Commentry Cards")
  end)
  send("/threads cards\r")
  visible("Beta Card")
  send(click("Beta Card"))
  visible("Review the beta plan")
  vim.fn.writefile({}, send_gate)
  local sends = calls("deliveries.send")
  send("s")
  wait("The Beta send did not start", function()
    return calls("deliveries.send") > sends
  end)
  send(f8)
  visible("F8 Cards")
  send("/threads close\r")
  wait("The view did not close while the send was pending", function()
    return not column("Commentry Cards")
  end)
  vim.fn.delete(send_gate)
  visible("submitted to this Pi session")
  wait("Pi did not receive the COMMENTRY_BATCH notification", function()
    return vim.uv.fs_stat(deliveries) ~= nil
  end)
  local log = vim.fn.readfile(deliveries)
  assert(#log == 1)
  local delivered = vim.json.decode(log[1]).items
  assert(#delivered == 1 and delivered[1].thread_id == ids["Beta Card"])
  local item = delivered[1]
  local function delivery()
    return api("deliveries.get", { delivery_id = item.delivery_id }).delivery
  end
  assert(delivery().state == "sent", "Native acceptance is not agent acknowledgement")
  assert(delivery().generation == item.generation)
  api("deliveries.ack", {
    key = "smoke-beta-ack",
    delivery_id = item.delivery_id,
    generation = item.generation,
  })
  assert(delivery().state == "working")
  api("deliveries.finish", {
    key = "smoke-beta-finish",
    delivery_id = item.delivery_id,
    generation = item.generation,
    body = "Beta answer from notice",
    harness = "pi",
  })
  assert(delivery().state == "completed")
  send("/threads cards\r")
  visible("Beta Card")
  send(f8)
  send("p")
  visible("This session")
  visible("Beta Card")
  send(f8)
  visible("F8 Cards")
  send("/threads close\r")
  wait("Expected /threads close after checking session tracking", function()
    return not column("Commentry Cards")
  end)
  send("/threads inbox\r")
  visible("Commentry Inbox")
  local fullscreen_draft = "Fullscreen draft survives approval"
  send("n" .. fullscreen_draft)
  visible(fullscreen_draft)
  vim.fn.writefile({}, approval)
  visible("Approve fixture read?")
  assert(not column("Commentry Inbox"), "The Inbox still covers the approval prompt")
  assert(not vim.uv.fs_stat(approval .. ".accepted"), "Approval was sent before explicit input")
  send("\027[B\r")
  wait("Pi did not resume the approved read", function()
    return vim.uv.fs_stat(approval .. ".accepted") ~= nil
  end)
  visible("Commentry Inbox")
  visible(fullscreen_draft)
  send(" intact")
  visible(fullscreen_draft .. " intact")
  local transports = vim.fn.readfile(mcp_log)
  assert(#transports == 1, "Pi did not reuse one Executor MCP bridge across views")
  vim.fn.delete(approval .. ".accepted")
  vim.fn.writefile({}, approval)
  visible("Approve fixture read?")
  assert(vim.uv.kill(assert(tonumber(transports[1])), "sigterm"))
  visible("Commentry Inbox")
  visible(fullscreen_draft .. " intact")
  assert(not vim.uv.fs_stat(approval .. ".accepted"), "An aborted prompt must not send approval")
  send(esc)
  wait("Expected Escape to park the fullscreen draft", function()
    return not column("Enter save")
  end)
  send(esc)
  wait("Expected Escape to close the fullscreen Inbox", function()
    return not column("Commentry Inbox")
  end)
  local other = api("threads.create", {
    checkout = { repo_key = "other-repo", worktree_key = "other-wt", name = "Other workspace project" },
    key = "other-pi-binding",
    title = "Other",
    body = "Other project thread",
  })
  cli({ "scope", "bind", "--project", root, "--project-id", other.project_id })
  send("/threads inbox\r")
  visible("Commentry Inbox")
  send("n")
  visible("Enter save")
  assert(not column(fullscreen_draft), "The original draft followed a different binding")
  send(esc)
  wait("Expected Escape to close the blank editor", function()
    return not column("Enter save")
  end)
  send(esc)
  wait("Expected Escape to close the other inbox", function()
    return not column("Commentry Inbox")
  end)
  cli({ "scope", "unbind", "--project", root })
  send("/threads inbox\r")
  visible("Commentry Inbox")
  send("n")
  visible("Enter save")
  visible(fullscreen_draft .. " intact")
  send(esc)
  visible("Draft kept in this session")
  send(esc)
  wait("Expected Escape to close the inbox", function()
    return not column("Commentry Inbox")
  end)
  vim.o.columns, vim.o.lines = 56, 26
  assert(vim.fn.jobresize(job, 56, 24) == 1, "Could not resize to a narrow pane")
  send("/threads inbox\r")
  visible("Commentry Inbox")
  visible("Enter Open")
  visible("Beta Card")
  assert(not column("UTC"), "The compact catalog should not display conversation history")
  send("\r")
  visible("Back to list")
  visible("UTC")
  send("?")
  visible("Keyboard shortcuts")
  send(esc)
  visible("UTC")
  send(esc)
  visible("Enter Open")
  send(esc)
  wait("Expected Escape to close the narrow inbox", function()
    return not column("Commentry Inbox")
  end)
  send("\004")
  assert(vim.fn.jobwait({ job }, 4000)[1] == 0, "Pi did not exit cleanly")
end

local ok, failure = xpcall(run, debug.traceback)
if job and job > 0 and vim.fn.jobwait({ job }, 0)[1] == -1 then
  vim.fn.jobstop(job)
  vim.fn.jobwait({ job }, 2000)
end
vim.fn.delete(root, "rf")
if not ok then
  vim.api.nvim_err_writeln(failure)
  vim.cmd.cquit()
end
print(
  "PASS: stock Pi shows fullscreen approval before resuming, preserves focus and drafts, caches history, and refreshes settled turns."
)
