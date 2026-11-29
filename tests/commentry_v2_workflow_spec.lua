---@module 'luassert'
local Evidence = require("commentry.inbox.v2_evidence")
local Source = require("commentry.inbox.source")
local Store = require("commentry.inbox.store")
local V2 = require("commentry.inbox.v2")
local repository = vim.uv.cwd()

describe("bound project inbox workflow", function()
  local checkout, env, cwd, chooser, file, db

  local function git(...)
    local argv = vim.list_extend({ "git", "-C", checkout }, { ... })
    local result = vim.system(argv, { text = true }):wait()
    assert.are.same(0, result.code, result.stderr)
    return vim.trim(result.stdout)
  end

  local function evidence(scope, id)
    local anchors = assert(V2.call(scope, "threads.anchors", { thread_id = id })).items
    local ids = vim.tbl_map(function(item)
      return item.anchor_id
    end, anchors)
    return assert(V2.call(scope, "anchors.evidence", { anchor_ids = ids }))
  end

  local function mapped(buf, key)
    for _, map in ipairs(vim.api.nvim_buf_get_keymap(buf, "n")) do
      if map.lhs == key then
        return map.callback()
      end
    end
    error("Missing mapping: " .. key)
  end

  local function save(body)
    vim.cmd.stopinsert()
    local popup = vim.api.nvim_get_current_buf()
    vim.api.nvim_buf_set_lines(popup, 0, -1, false, { body })
    mapped(popup, "<CR>")
  end

  local function displayed(text)
    local ok = vim.wait(8000, function()
      local buf = vim.fn.bufnr("commentry://thread")
      return buf >= 0 and table.concat(vim.api.nvim_buf_get_lines(buf, 0, -1, false), "\n"):find(text, 1, true) ~= nil
    end)
    assert.is_true(ok, "Waited for inbox to show: " .. text)
  end

  before_each(function()
    local old_executor = vim.fn.exepath("executor")
    checkout, cwd, chooser = vim.fn.tempname(), vim.uv.cwd(), vim.ui.select
    vim.fn.mkdir(checkout, "p")
    checkout = assert(vim.uv.fs_realpath(checkout))
    db = checkout .. "/workspace.sqlite"
    env = {}
    local bin = checkout .. "/bin"
    vim.fn.mkdir(bin, "p")
    local node = vim.fn.shellescape(vim.fn.exepath("node"))
      .. " --disable-warning=ExperimentalWarning --import "
      .. vim.fn.shellescape(repository .. "/tests/executor_loader.mjs")
      .. " "
      .. vim.fn.shellescape(repository .. "/tests/executor_v2_cli.ts")
    vim.fn.writefile({
      "#!/bin/sh",
      'case "$1:$2" in',
      [[whoami:*) if [ "$COMMENTRY_V2_FIXTURE_BROWSER" = 1 ]; then printf '%s\n' '{"mode":"browser"}'; else printf '%s\n' '{"mode":"automatic"}'; fi;;]],
      "setup:*|mcp:*|resume:*|call:tools.commentry.v2.*) exec " .. node .. ' "$@";;',
      "*) exec " .. vim.fn.shellescape(old_executor) .. ' "$@";;',
      "esac",
    }, bin .. "/executor")
    vim.fn.writefile({ "#!/bin/sh", "exec " .. node .. ' rex "$@"' }, bin .. "/rex")
    vim.fn.setfperm(bin .. "/executor", "rwx------")
    vim.fn.setfperm(bin .. "/rex", "rwx------")
    for k, value in pairs({
      PATH = bin .. ":" .. vim.env.PATH,
      XDG_STATE_HOME = checkout .. "/state",
      COMMENTRY_INBOX_DIR = checkout .. "/original",
      COMMENTRY_V2_FIXTURE_DB = db,
      COMMENTRY_V2_FIXTURE_MCP_LOG = db .. ".mcp",
      COMMENTRY_V2_FIXTURE_MCP_TRACE = db .. ".trace",
      COMMENTRY_V2_FIXTURE_BROWSER = "0",
      COMMENTRY_V2_FIXTURE_CHECKOUT = checkout,
    }) do
      env[k], vim.env[k] = vim.env[k] or vim.NIL, value
    end
    vim.cmd.cd(vim.fn.fnameescape(checkout))
    local setup = vim.system({ "executor", "setup" }, { text = true }):wait()
    assert.are.same(0, setup.code, setup.stderr)
    local reply = vim.json.decode(setup.stdout).execution
    assert.is_true(reply.ok, vim.inspect(reply.error))
  end)

  after_each(function()
    vim.cmd.stopinsert()
    local inbox = vim.fn.bufnr("commentry://inbox")
    if inbox >= 0 and vim.fn.bufwinid(inbox) >= 0 then
      mapped(inbox, "q")
    end
    if file and vim.api.nvim_buf_is_valid(file) then
      vim.api.nvim_buf_delete(file, { force = true })
    end
    file = nil
    vim.ui.select = chooser
    vim.cmd.cd(vim.fn.fnameescape(cwd))
    for k, value in pairs(env) do
      vim.env[k] = value ~= vim.NIL and value or nil
    end
    vim.fn.delete(checkout, "rf")
  end)

  it("captures, edits, sends and answers a v2 thread through the existing controls", function()
    local legacy = assert(Store.create({ project = checkout, pending = true, body = "Old draft stays put" }))
    vim.cmd("Commentry inbox bind")
    local scope = assert(V2.lookup(checkout))
    local line = "local " .. vim.fn.nr2char(945) .. " = 1"
    local lines = { "-- file", line, "return true" }
    -- A one-line comment in a file larger than a whole v2 artifact must save.
    for _ = 1, 4200 do
      lines[#lines + 1] = "-- " .. string.rep("x", 64)
    end
    lines[#lines + 1] = "-- unrelated tail"
    vim.fn.writefile(lines, checkout .. "/example.lua")
    vim.cmd.edit("example.lua")
    file = vim.api.nvim_get_current_buf()
    vim.bo[file].filetype = "lua"
    vim.api.nvim_win_set_cursor(0, { 2, 0 })
    vim.cmd("Commentry comment")
    save("Inspect this capture")
    assert.are.same(file, vim.api.nvim_get_current_buf())
    local ns = vim.api.nvim_get_namespaces()["commentry.inbox.locations"]
    assert.is_true(#vim.api.nvim_buf_get_extmarks(file, ns, 0, -1, {}) > 0)
    vim.cmd("Commentry inbox")
    displayed("Pending review")
    local list = vim.fn.bufnr("commentry://inbox")
    local catalog = assert(V2.call(scope, "threads.list", { project_id = scope.project_id }))
    local id = assert(catalog.items[1]).id
    assert.are.same(1, #catalog.items)
    mapped(list, "ge")
    save("Reproduce the issue")
    displayed("Reproduce the issue")
    assert.are.same(0, #assert(V2.call(scope, "requests.list", { thread_id = id })).items)

    mapped(list, "s")
    displayed("Queued for delivery")
    vim.ui.select = function(items, _, select)
      select(items[1])
    end
    mapped(list, "S")
    displayed("Agent has not acknowledged receipt")
    assert.is_true(vim.wait(8000, function()
      return vim.uv.fs_stat(db .. ".delivery") ~= nil
    end))
    local notification = vim.fn.readfile(db .. ".delivery")
    assert.are.same("COMMENTRY_BATCH_V2", notification[1])
    local item = vim.json.decode(notification[#notification]).items[1]
    assert.are.same(id, item.thread_id)
    local request = assert(V2.call(scope, "requests.get", { request_id = item.request_id }))
    assert.are.same(item.attempt_id, request.attempt.id)
    assert.are.same("Reproduce the issue", request.instructions)
    local captured = assert(V2.call(scope, "anchors.evidence", { anchor_ids = request.anchors }))[1]
    assert.are.same(line .. "\n", Evidence.excerpt(captured))
    assert.is_nil(captured.version.data:find("unrelated tail", 1, true))
    local excerpt = assert(Evidence.source(captured))
    assert.are.same(1, excerpt.excerpt_first, "an excerpt starting at line one is still partial")
    assert.are.same({ 2, 2 }, { excerpt.first, excerpt.last })
    assert(V2.call(scope, "requests.acknowledge", { attempt_id = item.attempt_id, key = "test-received" }))
    mapped(list, "R")
    displayed("Fetched by agent / Awaiting answer")
    assert(
      V2.call(scope, "requests.finish", { attempt_id = item.attempt_id, key = "test-answer", body = "Reproduced." })
    )
    mapped(list, "R")
    displayed("Reproduced.")
    local thread = assert(V2.call(scope, "threads.get", { thread_id = id })).thread
    assert.is_true(thread.unread)
    assert.is_false(thread.resolved)
    mapped(list, "u")
    assert.is_true(vim.wait(8000, function()
      local body = vim.api.nvim_buf_get_lines(vim.fn.bufnr("commentry://thread"), 1, 2, false)[1]
      return body and not body:find("Unread", 1, true)
    end))
    mapped(list, "u")
    displayed("Unread / ")
    assert.is_true(assert(V2.call(scope, "threads.get", { thread_id = id })).thread.unread)

    require("commentry.inbox").new_thread({ "> Reproduced." }, {
      kind = "text",
      lines = { "Reproduced." },
      origin = "thread:" .. id,
    }, checkout)
    save("Investigate the separate case")
    displayed("Investigate the separate case")
    local links = assert(V2.call(scope, "threads.links", { thread_id = id, incoming = true }))
    assert.are.same(1, #links.items)
    assert.are.same("derived_from", links.items[1].kind)
    assert.is_true(assert(V2.call(scope, "threads.get", { thread_id = links.items[1].related_id })).thread.pending)

    local capture = assert(require("commentry.inbox.source").capture(file, 3, 3))
    capture.body = "A code card for a thread that has never been opened"
    assert(Store.create(capture))
    mapped(list, "R")
    assert.is_true(
      vim.wait(8000, function()
        local marks = vim.api.nvim_buf_get_extmarks(file, ns, 0, -1, { details = true })
        return vim.inspect(marks):find(capture.body, 1, true) ~= nil
      end),
      "the inbox refresh retains cards for unselected code threads"
    )
    assert.is_true(assert(Store.get(legacy)).pending)
    assert.are.same(0, #assert(Store.get(legacy)).queue)
    vim.cmd("Commentry inbox unbind")
    vim.cmd("Commentry inbox")
    displayed("Old draft stays put")
  end)

  it("shows expiry without a feed event and retries only the saved request on t", function()
    vim.cmd("Commentry inbox bind")
    local scope = assert(V2.lookup(checkout))
    local id = assert(Store.create({ project = checkout, body = "Original request", pending = true }))
    local request = assert(V2.call(scope, "requests.send", { thread_id = id, key = "send-before-expiry" }))
    assert(V2.call(scope, "messages.post", { thread_id = id, key = "later-note", body = "Later unsent note" }))
    assert(Store.command({ "agent", "--project", checkout, "attach", "fixture/session/123", "--select-only" }))
    local claim = assert(V2.call(scope, "requests.claim", {
      request_id = request.id,
      lease_ms = 4000,
      key = "expiring-attempt",
    }))
    vim.cmd("Commentry inbox")
    displayed("Agent has not acknowledged receipt")
    displayed("Agent delivery expired")
    assert.are.same(0, #assert(V2.call(scope, "changes", { after = claim.cursor })).items)
    assert.is_nil(vim.uv.fs_stat(db .. ".delivery"), "expiry must not send automatically")

    vim.ui.select = function(items, _, select)
      assert.is_true(vim.tbl_contains(items, "Retry request"))
      select("Retry request")
    end
    mapped(vim.fn.bufnr("commentry://inbox"), "t")
    assert.is_true(vim.wait(8000, function()
      return vim.uv.fs_stat(db .. ".delivery") ~= nil
    end))
    local notification = vim.fn.readfile(db .. ".delivery")
    local sent = vim.json.decode(notification[#notification]).items[1]
    assert.are.same(request.id, sent.request_id)
    assert.are.same(id, sent.thread_id)
    assert.is_true(claim.attempt.id ~= sent.attempt_id)
    assert.matches("Check the session and worktree for partial", table.concat(notification, "\n"), 1, true)
    local work = assert(V2.call(scope, "requests.get", { request_id = request.id }))
    assert.are.same(2, work.attempt.generation)
    assert.are.same("Original request", work.instructions)
    local history = assert(V2.call(scope, "requests.history", { request_id = request.id, thread_id = id }))
    assert.are.same(
      { "Original request" },
      vim.tbl_map(function(message)
        return message.body
      end, history.items)
    )
    assert.are.same(1, #assert(V2.call(scope, "requests.list", { thread_id = id })).items)
    displayed("Agent has not acknowledged receipt")
  end)

  it("saves and claims multiple threads through one warm host connection", function()
    vim.cmd("Commentry inbox bind")
    local scope = assert(V2.lookup(checkout))
    assert(Store.create({ project = checkout, body = "Batch one", pending = true }))
    assert(Store.create({ project = checkout, body = "Batch two", pending = true }))
    assert(Store.command({ "agent", "--project", checkout, "attach", "fixture/session/123", "--select-only" }))
    local bridges = #vim.fn.readfile(db .. ".mcp")
    local args = {
      "agent",
      "--project",
      checkout,
      "inbox-v2",
      "--workspace",
      scope.workspace,
      "--project-id",
      scope.project_id,
      "--action",
      "send-all",
    }
    local receipt = assert(Store.command(args))
    assert.are.same(2, receipt.sent)
    assert.are.same(bridges + 1, #vim.fn.readfile(db .. ".mcp"))
    local routes = {}
    for _, line in ipairs(vim.fn.readfile(db .. ".trace")) do
      local route = vim.json.decode(line).tool
      routes[route] = (routes[route] or 0) + 1
    end
    assert.are.same(1, routes["v2.requests.send_batch"])
    assert.are.same(1, routes["v2.requests.claim_batch"])
    assert.is_nil(routes["v2.requests.send"])
    assert.is_nil(routes["v2.requests.claim"])
    local notification = vim.fn.readfile(db .. ".delivery")
    assert.are.same(2, #vim.json.decode(notification[#notification]).items)
  end)

  it("continues a browser-approved claim on the original host without replay", function()
    vim.cmd("Commentry inbox bind")
    local scope = assert(V2.lookup(checkout))
    local memberships = assert(V2.call(scope, "workspaces.list", {}))
    scope.identity = assert(memberships.items[1].identity)
    assert(V2.bind(checkout, scope))
    vim.env.COMMENTRY_INBOX_DIR = checkout .. "/owner's inbox"
    local first = assert(Store.create({ project = checkout, body = "Approved work", pending = true }))
    local second = assert(Store.create({ project = checkout, body = "Also approved", pending = true }))
    assert(Store.command({ "agent", "--project", checkout, "attach", "fixture/session/123", "--select-only" }))
    vim.env.COMMENTRY_V2_FIXTURE_BROWSER = "1"
    local args = {
      "agent",
      "--project",
      checkout,
      "inbox-v2",
      "--workspace",
      scope.workspace,
      "--project-id",
      scope.project_id,
      "--identity",
      scope.identity,
    }
    local pause = assert(Store.command(vim.list_extend(vim.deepcopy(args), { "--action", "send-all" })))
    assert.are.same(0, pause.sent)
    assert.matches("resume-claim", pause.errors[1], 1, true)
    assert.matches("fixture-approval", pause.errors[1], 1, true)
    assert.is_nil(vim.uv.fs_stat(db .. ".delivery"))
    local resume = assert(pause.errors[1]:match("continue with (.-) after answering in the browser"))
    local function resume_from_elsewhere()
      local result = vim
        .system({ "sh", "-c", resume }, { cwd = repository, env = { COMMENTRY_INBOX_DIR = "" }, text = true })
        :wait()
      assert.are.same(0, result.code, result.stderr)
      return vim.json.decode(result.stdout).result
    end
    local resumed = assert(resume_from_elsewhere())
    assert.are.same(1, resumed.sent)
    assert.are.same(1, resumed.skipped)
    local notice = vim.fn.readfile(db .. ".delivery")
    local item = vim.json.decode(notice[#notice]).items[1]
    assert.are.same(first < second and second or first, item.thread_id)
    local request = assert(V2.call(scope, "requests.get", { request_id = item.request_id }))
    assert.are.same(item.attempt_id, request.attempt.id)
    vim.fn.delete(db .. ".delivery")
    assert.are.same(0, assert(resume_from_elsewhere()).sent)
    assert.is_nil(vim.uv.fs_stat(db .. ".delivery"))
  end)

  it("rejects queue mode conflicts and stale handoff attempts", function()
    vim.cmd("Commentry inbox bind")
    local scope = assert(V2.lookup(checkout))
    local thread = assert(Store.create({ project = checkout, body = "Steer-only work" }))
    assert(Store.command({ "agent", "--project", checkout, "attach", "fixture/session/123", "--select-only" }))
    local host = assert(vim.uv.os_gethostname())
    local session = assert(V2.call(scope, "sessions.register", {
      key = "mode-session",
      host = host,
      runtime = "codex",
      external_id = "fixture/session/123",
    }))
    local request = assert(V2.call(scope, "requests.send", {
      key = "saved-steer",
      thread_id = thread,
      mode = "steer",
      recipient_session_id = session.id,
    }))
    local args = {
      "agent",
      "--project",
      checkout,
      "inbox-v2",
      "--workspace",
      scope.workspace,
      "--project-id",
      scope.project_id,
      "--thread",
      thread,
    }
    local conflict =
      assert(Store.command(vim.list_extend(vim.deepcopy(args), { "--action", "send", "--mode", "queue" })))
    assert.matches("already saved in steer mode", conflict.errors[1])
    assert.is_nil(vim.uv.fs_stat(db .. ".delivery"))
    local first = assert(
      V2.call(scope, "requests.claim", { key = "first-claim", request_id = request.id, session_id = session.id })
    ).attempt
    local observed = assert(V2.call(scope, "requests.get", { request_id = request.id }))
    assert(V2.call(scope, "requests.assign", {
      key = "explicit-reassignment",
      request_id = request.id,
      expected_route = observed.route_seq,
      expected_attempt = first.id,
      recipient_session_id = session.id,
    }))
    local replacement = assert(
      V2.call(scope, "requests.claim", { key = "replacement-claim", request_id = request.id, session_id = session.id })
    ).attempt
    local stale = assert(Store.command(vim.list_extend(args, { "--action", "handoff", "--attempt-id", first.id })))
    assert.matches("delivery attempt has changed", stale.errors[1])
    local current = assert(V2.call(scope, "requests.get", { request_id = request.id }))
    assert.are.same(replacement.id, current.attempt.id)
    assert.is_nil(vim.uv.fs_stat(db .. ".delivery"))
  end)

  it("keeps a new thread unsaved if its checkout is rebound while composing", function()
    vim.cmd("Commentry inbox bind")
    local original = assert(V2.lookup(checkout))
    local target = assert(V2.call(original, "projects.create", { key = "rebind-test", name = "Other project" }))
    require("commentry.inbox").new_thread({}, nil, checkout)
    local composer = vim.api.nvim_get_current_buf()
    local replacement = vim.tbl_extend("force", original, { project_id = target.id })
    assert(V2.bind(checkout, replacement))
    save("This draft should stay unsaved")
    assert.are.same(composer, vim.api.nvim_get_current_buf())
    for _, scope in ipairs({ original, replacement }) do
      local threads = assert(V2.call(scope, "threads.list", { project_id = scope.project_id }))
      assert.are.same(0, #threads.items)
    end
    vim.api.nvim_buf_delete(composer, { force = true })
  end)

  it("pins a matching Git object and keeps unsaved text authoritative", function()
    git("init", "-q")
    git("config", "remote.origin.url", "https://user:fake-password@example.invalid/team/repo.git?fake-token=x")
    local lines = {}
    for index = 1, 90 do
      lines[index] = "return " .. index
    end
    vim.fn.writefile(lines, checkout .. "/example.lua")
    git("add", "example.lua")
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "base")
    local commit, blob = git("rev-parse", "HEAD"), git("rev-parse", "HEAD:example.lua")
    vim.cmd("Commentry inbox bind")
    local scope = assert(V2.lookup(checkout))
    vim.cmd.edit("example.lua")
    file = vim.api.nvim_get_current_buf()
    local function save_line()
      local capture = assert(Source.capture(file, 40, 40))
      capture.body, capture.pending = "Review this line", true
      local id = assert(Store.create(capture))
      return evidence(scope, id)[1]
    end
    local committed = save_line()
    local saved = assert(Evidence.source(committed))
    assert.are.same(40, saved.first)
    assert.is_true(saved.excerpt_first > 1)
    assert.are.same("return 40\n", Evidence.excerpt(committed))
    assert.are.same(commit, saved.git.exact_commit)
    assert.are.same(blob, saved.git.exact_blob)
    assert.are.same("example.invalid/team/repo.git", saved.git.repository)

    vim.api.nvim_buf_set_lines(file, 39, 40, false, { "return 'unsaved'" })
    local thread = { project = checkout, source = saved }
    assert.is_true(Source.compare(thread, "since", 4).unlocated)
    assert.is_true(Source.compare(thread, "since", 16).changed, "expanded context can use the exact blob")
    local unsaved = save_line()
    assert.are.same("return 'unsaved'\n", Evidence.excerpt(unsaved))
    assert.are.same("working-tree", unsaved.version.revision)
    assert.is_nil(unsaved.version.capture.git.exact_commit)
    assert.is_nil(unsaved.version.capture.git.exact_blob)
  end)

  it("saves the selected Diffview hunk and the two displayed Git versions", function()
    git("init", "-q")
    local before, after = {}, {}
    for index = 1, 70 do
      before[index] = "line " .. index
      after[index] = before[index]
    end
    -- The single capture mutation accepts both anchors as typed data even
    -- when the evidence is larger than Executor's program limit.
    after[8], after[55] = "new value " .. string.rep("x", 65536), "unrelated edit"
    vim.fn.writefile(before, checkout .. "/old.lua")
    git("add", "old.lua")
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "base")
    local commit = git("rev-parse", "HEAD")
    git("mv", "old.lua", "new.lua")
    vim.fn.writefile(after, checkout .. "/new.lua")
    git("add", "new.lua")
    local index_blob = git("rev-parse", ":0:new.lua")
    vim.cmd("Commentry inbox bind")
    local scope = assert(V2.lookup(checkout))
    local left = vim.api.nvim_create_buf(false, true)
    file = vim.api.nvim_create_buf(false, true)
    vim.api.nvim_buf_set_lines(left, 0, -1, false, before)
    vim.api.nvim_buf_set_lines(file, 0, -1, false, after)
    local lib = package.loaded["diffview.lib"]
    local adapter = { ctx = { toplevel = checkout } }
    package.loaded["diffview.lib"] = {
      get_current_view = function()
        return {
          cur_entry = {
            layout = {
              a = { file = { bufnr = left, path = "old.lua", rev = { commit = commit }, adapter = adapter } },
              b = { file = { bufnr = file, path = "new.lua", rev = { stage = 0 }, adapter = adapter } },
            },
          },
        }
      end,
    }
    local ok, capture, failure = pcall(Source.capture, file, 8, 8)
    package.loaded["diffview.lib"] = lib
    vim.api.nvim_buf_delete(left, { force = true })
    assert(ok, capture)
    assert(capture, failure)
    capture.body, capture.pending = "Review the renamed file", true
    local id = assert(Store.create(capture))
    local items = evidence(scope, id)
    assert.are.same(2, #items)
    assert.are.same(after[8] .. "\n", Evidence.excerpt(items[1]))
    local patch = items[2].version
    assert.matches("--- a/old.lua\n+++ b/new.lua", patch.data, 1, true)
    assert.matches("-line 8\n+new value", patch.data, 1, true)
    assert.is_nil(patch.data:find("unrelated edit", 1, true))
    assert.are.same(commit, patch.base_revision)
    assert.are.same(index_blob, patch.capture.git.new_blob)
    local request = assert(V2.call(scope, "requests.send", { thread_id = id, key = "send-with-diff" }))
    assert.are.same(2, #assert(V2.call(scope, "requests.get", { request_id = request.id })).anchors)
    vim.cmd("Commentry inbox")
    displayed("Review the renamed file")
    local source = vim.fn.bufnr("commentry://source")
    local rows = table.concat(vim.api.nvim_buf_get_lines(source, 0, -1, false), "\n")
    assert.matches("Captured Diffview hunk", rows, 1, true)
  end)
end)
