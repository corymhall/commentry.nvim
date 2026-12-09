---@module 'luassert'
local Agent = require("commentry.inbox.agent")
local Api = require("commentry.inbox.api")
local CLI = require("commentry.inbox.cli")
local Evidence = require("commentry.inbox.evidence")
local Source = require("commentry.inbox.source")
local repository = vim.uv.cwd()

describe("unversioned inbox end-to-end workflow", function()
  local checkout, env, cwd, chooser, file, db, orig_thread, orig_call, orig_locations, diffview_lib

  local function await(start)
    local done, value, failure = false, nil, nil
    start(function(res, err)
      done, value, failure = true, res, err
    end)
    assert.is_true(vim.wait(8000, function()
      return done
    end))
    return value, failure
  end

  local function call(tool, input)
    return await(function(done)
      Api.call(tool, input, done)
    end)
  end

  local function git(...)
    local argv = vim.list_extend({ "git", "-C", checkout }, { ... })
    local result = vim.system(argv, { text = true }):wait()
    assert.are.same(0, result.code, result.stderr)
    return vim.trim(result.stdout)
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
    return popup
  end

  local function displayed(text)
    local ok = vim.wait(8000, function()
      local buf = vim.fn.bufnr("commentry://thread")
      return buf >= 0 and table.concat(vim.api.nvim_buf_get_lines(buf, 0, -1, false), "\n"):find(text, 1, true) ~= nil
    end)
    assert.is_true(ok, "Waited for inbox to show: " .. text)
  end

  before_each(function()
    checkout, cwd, chooser = vim.fn.tempname(), vim.uv.cwd(), vim.ui.select
    orig_thread, orig_call, orig_locations = Api.thread, Api.call, Api.locations
    diffview_lib = package.loaded["diffview.lib"]
    vim.fn.mkdir(checkout, "p")
    checkout = assert(vim.uv.fs_realpath(checkout))
    db = checkout .. "/workspace.sqlite"
    env = {}
    local bin = checkout .. "/bin"
    vim.fn.mkdir(bin, "p")
    local shim = vim.fn.shellescape(repository .. "/tests/fixtures/executor")
    vim.fn.writefile({ "#!/bin/sh", "exec " .. shim .. ' "$@"' }, bin .. "/executor")
    vim.fn.writefile({ "#!/bin/sh", "exec " .. shim .. ' rex "$@"' }, bin .. "/rex")
    vim.fn.setfperm(bin .. "/executor", "rwx------")
    vim.fn.setfperm(bin .. "/rex", "rwx------")
    for k, value in pairs({
      PATH = bin .. ":" .. vim.env.PATH,
      XDG_STATE_HOME = checkout .. "/state",
      COMMENTRY_INBOX_DIR = checkout .. "/state/commentry",
      COMMENTRY_FIXTURE_DB = db,
      COMMENTRY_FIXTURE_MCP_LOG = db .. ".mcp",
      COMMENTRY_FIXTURE_MCP_TRACE = db .. ".trace",
      COMMENTRY_FIXTURE_CLI_TRACE = db .. ".cli",
      COMMENTRY_FIXTURE_LOSE_SEND_REPLY = "",
      COMMENTRY_FIXTURE_BROWSER = "0",
      COMMENTRY_FIXTURE_CHECKOUT = checkout,
      COMMENTRY_EXECUTOR_HOST = vim.NIL,
      EXECUTOR_HOST = vim.NIL,
    }) do
      env[k], vim.env[k] = vim.env[k] or vim.NIL, value
    end
    Api.clear_scope()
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
    Api.thread, Api.call, Api.locations, package.loaded["diffview.lib"] =
      orig_thread, orig_call, orig_locations, diffview_lib
    Api.clear_scope()
    vim.cmd.cd(vim.fn.fnameescape(cwd))
    for k, value in pairs(env) do
      vim.env[k] = value ~= vim.NIL and value or nil
    end
    vim.fn.delete(checkout, "rf")
  end)

  it("auto-provisions on first save and keeps linked worktrees separate until whole-project view", function()
    git("init")
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "commit.gpgSign=false",
      "commit",
      "--allow-empty",
      "-m",
      "fixture"
    )
    local linked = checkout .. "/linked"
    git("worktree", "add", "--detach", linked)
    vim.cmd("Commentry inbox")
    displayed("No threads in this scope")
    mapped(vim.fn.bufnr("commentry://inbox"), "n")
    save("Main worktree conversation")
    displayed("Main worktree conversation")
    mapped(vim.fn.bufnr("commentry://inbox"), "q")

    vim.cmd.cd(vim.fn.fnameescape(linked))
    vim.cmd("Commentry inbox")
    displayed("No threads in this scope")
    mapped(vim.fn.bufnr("commentry://inbox"), "n")
    save("Linked worktree conversation")
    displayed("Linked worktree conversation")
    local function listing()
      return table.concat(vim.api.nvim_buf_get_lines(vim.fn.bufnr("commentry://inbox"), 0, -1, false), "\n")
    end
    assert.is_nil(listing():find("Main worktree", 1, true))
    vim.cmd("Commentry inbox project")
    assert.is_true(vim.wait(8000, function()
      local text = listing()
      return text:find("Main worktree", 1, true) ~= nil and text:find("Linked worktree", 1, true) ~= nil
    end))
  end)

  it("captures, edits, queues, attaches, delivers COMMENTRY_BATCH, finishes, branches, and resends cleanly", function()
    local line = "local " .. vim.fn.nr2char(945) .. " = 1"
    local lines = { "-- file", line, "return true" }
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
    assert.is_true(vim.wait(8000, function()
      return vim.api.nvim_get_current_buf() == file
    end))
    local ns = vim.api.nvim_get_namespaces()["commentry.inbox.locations"]
    assert.is_true(vim.wait(8000, function()
      return #vim.api.nvim_buf_get_extmarks(file, ns, 0, -1, {}) > 0
    end))

    vim.cmd("Commentry inbox")
    displayed("Draft /")
    local list = vim.fn.bufnr("commentry://inbox")
    local scope = assert(await(function(done)
      Api.resolve_scope(checkout, done)
    end))
    local synced = assert(await(function(done)
      Api.sync(scope, {}, done)
    end))
    assert.are.same(1, #synced.threads)
    local id = synced.threads[1].id

    mapped(list, "ge")
    save("Reproduce the issue")
    displayed("Reproduce the issue")

    mapped(list, "s")
    displayed("Queued for delivery")

    vim.ui.select = function(items, _, select)
      select(items[1])
    end
    mapped(list, "S")
    displayed("Sent to agent")
    assert.is_true(vim.wait(8000, function()
      return vim.uv.fs_stat(db .. ".delivery") ~= nil
    end))
    local notification = vim.fn.readfile(db .. ".delivery")
    assert.are.same("COMMENTRY_BATCH", notification[1])
    local item = vim.json.decode(notification[#notification]).items[1]
    assert.are.same(id, item.thread_id)
    assert.are.same(2, item.generation)

    local picked = assert(call("deliveries.get", { delivery_id = item.delivery_id }))
    assert.are.same("Reproduce the issue", picked.delivery.instructions)
    assert.are.same(line .. "\n", Evidence.excerpt(picked.captures[1]))
    assert.is_nil(picked.captures[1].data:find("unrelated tail", 1, true))
    local excerpt = assert(Evidence.source(picked.captures[1]))
    assert.are.same(1, excerpt.excerpt_first)
    assert.are.same({ 2, 2 }, { excerpt.first, excerpt.last })

    assert(call("deliveries.ack", { delivery_id = item.delivery_id, generation = item.generation, key = "ack-1" }))
    mapped(list, "R")
    displayed("Acknowledged by agent / Working")

    -- Resending to the active agent overwrites cleanly with bumped generation.
    vim.fn.delete(db .. ".delivery")
    mapped(list, "s")
    assert.is_true(vim.wait(8000, function()
      return vim.uv.fs_stat(db .. ".delivery") ~= nil
    end))
    local resent = vim.json.decode(vim.fn.readfile(db .. ".delivery")[#vim.fn.readfile(db .. ".delivery")]).items[1]
    assert.are.same(item.delivery_id, resent.delivery_id)
    assert.are.same(3, resent.generation)

    assert(call("deliveries.ack", { delivery_id = resent.delivery_id, generation = resent.generation, key = "ack-2" }))
    assert(call("deliveries.finish", {
      delivery_id = resent.delivery_id,
      generation = resent.generation,
      body = "Reproduced.",
      harness = "codex",
      key = "finish-1",
    }))
    mapped(list, "R")
    displayed("Reproduced.")
    local detail = assert(call("inbox.thread", { thread_id = id }))
    assert.is_true(detail.thread.unread)
    assert.are.same("open", detail.thread.status)

    mapped(list, "u")
    assert.is_true(vim.wait(8000, function()
      local line2 = vim.api.nvim_buf_get_lines(vim.fn.bufnr("commentry://thread"), 1, 2, false)[1]
      return line2 and not line2:find("Unread", 1, true)
    end))
    mapped(list, "u")
    displayed("Unread / ")
    assert.is_true(assert(call("inbox.thread", { thread_id = id })).thread.unread)

    require("commentry.inbox").new_thread({ "> Reproduced." }, {
      kind = "text",
      lines = { "Reproduced." },
      origin = "thread:" .. id,
    }, checkout)
    save("Investigate the separate case")
    displayed("Investigate the separate case")
    local after_branch = assert(await(function(done)
      Api.sync(scope, {}, done)
    end))
    local branched
    for _, row in ipairs(after_branch.threads) do
      if row.origin_thread_id == id then
        branched = row
      end
    end
    assert.is_truthy(branched)
    assert.are.same("draft", branched.status)

    local capture = assert(Source.capture(file, 3, 3))
    capture.body = "A code card for a thread that has never been opened"
    assert(await(function(done)
      Api.create(scope, capture, Api.key(), done)
    end))
    mapped(list, "R")
    assert.is_true(
      vim.wait(8000, function()
        local marks = vim.api.nvim_buf_get_extmarks(file, ns, 0, -1, { details = true })
        return vim.inspect(marks):find(capture.body, 1, true) ~= nil
      end),
      "the inbox refresh retains cards for unselected code threads"
    )
    vim.cmd("Commentry inbox " .. id)
    displayed("Reproduced.")
  end)

  it("sends all unsent threads in a worktree with gs and refuses canceling a non-queued delivery", function()
    local scope = assert(await(function(done)
      Api.resolve_scope(checkout, done)
    end))
    local function create(body, draft)
      return assert(await(function(done)
        Api.create(scope, { project = checkout, body = body, draft = draft }, Api.key(), done)
      end))
    end
    local open_t = create("Open unsent thread", false)
    local draft_t = create("Draft unsent thread", true)
    local resolved_t = create("Resolved thread", false)
    assert(call("threads.resolve", { thread_id = resolved_t, resolved = true, key = "res-1" }))
    assert(await(function(done)
      CLI.agent("select", checkout, { "fixture/session/123" }, nil, done)
    end))

    require("commentry.inbox").open(nil, { thread = open_t })
    displayed("Open unsent thread")
    mapped(vim.fn.bufnr("commentry://inbox"), "gs")
    assert.is_true(vim.wait(8000, function()
      return vim.uv.fs_stat(db .. ".delivery") ~= nil
    end))
    local lines = vim.fn.readfile(db .. ".delivery")
    local sent = vim.json.decode(lines[#lines]).items
    assert.are.same(2, #sent)
    local by_thread = {}
    for _, item in ipairs(sent) do
      by_thread[item.thread_id] = item
    end
    assert.is_truthy(by_thread[open_t])
    assert.is_truthy(by_thread[draft_t])
    assert.is_nil(by_thread[resolved_t])

    -- Trying to cancel a delivery that is already sent must not cancel it.
    local canceled = false
    Agent.cancel({ id = open_t, delivery = { state = "sent" } }, function()
      canceled = true
    end)
    vim.wait(200)
    assert.is_false(canceled)
    assert.are.same(
      "sent",
      assert(call("deliveries.get", { delivery_id = by_thread[open_t].delivery_id })).delivery.state
    )
  end)

  it("keeps a new thread unsaved if its checkout binding changes while composing", function()
    local scope = assert(await(function(done)
      Api.resolve_scope(checkout, done)
    end))
    local seed = assert(await(function(done)
      Api.create(scope, { project = checkout, body = "Seed project A" }, Api.key(), done)
    end))
    local proj_a = assert(call("inbox.thread", { thread_id = seed })).thread.project_id
    local other = assert(call("threads.create", {
      key = "seed-other",
      title = "Other",
      body = "Seed project B",
      checkout = { repo_key = "other-repo", worktree_key = "other-wt", name = "Other" },
    }))
    local proj_b = other.project_id

    assert(await(function(done)
      Api.bind(checkout, { project_id = proj_a }, done)
    end))
    require("commentry.inbox").new_thread({}, nil, checkout)
    local composer = vim.api.nvim_get_current_buf()
    assert(await(function(done)
      Api.bind(checkout, { project_id = proj_b }, done)
    end))
    save("This draft should stay unsaved")
    vim.wait(300)
    assert.are.same(composer, vim.api.nvim_get_current_buf())
    assert.are.same(1, #assert(call("inbox.sync", { scope = "project", project_id = proj_a })).threads)
    assert.are.same(1, #assert(call("inbox.sync", { scope = "project", project_id = proj_b })).threads)
    vim.api.nvim_buf_delete(composer, { force = true })
  end)

  it("disables source navigation while thread history is delayed and supersedes stale fetches", function()
    local scope = assert(await(function(done)
      Api.resolve_scope(checkout, done)
    end))
    local function make_capture(path, body)
      vim.fn.writefile({ path .. " example" }, checkout .. "/" .. path)
      vim.cmd.edit(path)
      local capture = assert(Source.capture(vim.api.nvim_get_current_buf(), 1, 1))
      capture.body = body
      return assert(await(function(done)
        Api.create(scope, capture, Api.key(), done)
      end))
    end
    local second = make_capture("second.lua", "Other file")
    local first = make_capture("first.lua", "Initial file")
    file = vim.api.nvim_get_current_buf()
    local other_file = vim.fn.bufnr("second.lua")
    require("commentry.inbox").open(nil, { project = checkout, thread = first })
    displayed("Initial file")
    local source = vim.fn.bufnr("commentry://source")
    assert.is_true(vim.wait(8000, function()
      return vim.fn.bufwinid(source) > 0
    end))
    local pending
    Api.thread = function(tid, snapshot, done)
      if tid == second then
        pending = done
      else
        orig_thread(tid, snapshot, done)
      end
    end
    local list = vim.fn.bufnr("commentry://inbox")
    local list_win = vim.fn.bufwinid(list)
    for row, line in ipairs(vim.api.nvim_buf_get_lines(list, 0, -1, false)) do
      if line:find("Other file", 1, true) then
        vim.api.nvim_set_current_win(list_win)
        vim.api.nvim_win_set_cursor(list_win, { row, 0 })
        break
      end
    end
    vim.api.nvim_exec_autocmds("CursorMoved", { buffer = list })
    displayed("Loading conversation...")
    assert.are.same(-1, vim.fn.bufwinid(source))
    mapped(list, "gf")
    assert.are.same(list_win, vim.api.nvim_get_current_win())
    assert(pending)(nil, "Delayed read failed")
    displayed("Unable to load conversation")
    mapped(list, "gf")
    assert.are.same(list_win, vim.api.nvim_get_current_win())
    Api.thread = orig_thread
    vim.api.nvim_exec_autocmds("CursorMoved", { buffer = list })
    assert.is_true(vim.wait(8000, function()
      return vim.fn.bufwinid(source) > 0
    end))
    mapped(list, "gf")
    assert.are.same(other_file, vim.api.nvim_get_current_buf())
    vim.api.nvim_set_current_win(list_win)
    mapped(list, "q")
    vim.api.nvim_buf_delete(other_file, { force = true })
  end)

  it("loads only the selected Diffview path and clears cached cards on unbind/rebind", function()
    local scope = assert(await(function(done)
      Api.resolve_scope(checkout, done)
    end))
    local Locations = require("commentry.inbox.locations")
    local function make_capture(path, body)
      vim.fn.writefile({ path .. " content" }, checkout .. "/" .. path)
      vim.cmd.edit(path)
      local buf = vim.api.nvim_get_current_buf()
      local capture = assert(Source.capture(buf, 1, 1))
      capture.body = body
      local id = assert(await(function(done)
        Api.create(scope, capture, Api.key(), done)
      end))
      local scratch = vim.api.nvim_create_buf(false, true)
      vim.bo[scratch].buftype = "nowrite"
      vim.api.nvim_buf_set_lines(scratch, 0, -1, false, capture.source.lines)
      return {
        file = { bufnr = scratch, path = path, adapter = { ctx = { toplevel = checkout } } },
        normal = buf,
        id = id,
      }
    end
    local first = make_capture("first.lua", "First file card")
    local second = make_capture("second.lua", "Second file card")
    file = second.file.bufnr
    local entry = { layout = { b = first } }
    package.loaded["diffview.lib"] = {
      get_current_view = function()
        return { cur_entry = entry }
      end,
    }
    local callbacks, paths = {}, {}
    Api.locations = function(s, project, path, done)
      paths[#paths + 1] = path
      local n = #paths
      orig_locations(s, project, path, function(rows, err)
        callbacks[n] = function()
          done(rows, err)
        end
      end)
    end
    local diffview = require("commentry.diffview")
    local ns = vim.api.nvim_create_namespace("commentry.inbox.locations")
    local function select_slot(slot)
      entry.layout.b = slot
      vim.api.nvim_win_set_buf(0, slot.file.bufnr)
      diffview.refresh()
    end
    local function has_card(buf, text)
      local marks = vim.api.nvim_buf_get_extmarks(buf, ns, 0, -1, { details = true })
      return vim.inspect(marks):find(text, 1, true) ~= nil
    end
    select_slot(first)
    select_slot(second)
    assert.is_true(vim.wait(8000, function()
      return callbacks[1] ~= nil and callbacks[2] ~= nil
    end))
    assert.are.same({ "first.lua", "second.lua" }, paths)
    callbacks[2]()
    assert.is_true(has_card(second.file.bufnr, "Second file card"))
    assert.is_true(has_card(second.normal, "Second file card"))
    local candidate
    vim.api.nvim_win_set_buf(0, second.normal)
    Locations.choose_at_cursor(function(thread)
      candidate = thread.id
    end)
    assert.are.same(second.id, candidate)

    local other = assert(call("threads.create", {
      key = "other-bind-proj",
      title = "Other",
      body = "Empty project",
      checkout = { repo_key = "empty-repo", worktree_key = "empty-wt", name = "Empty" },
    }))
    assert(await(function(done)
      Api.bind(checkout, { project_id = other.project_id }, done)
    end))
    assert.is_false(has_card(second.normal, "Second file card"))
    for _, slot in ipairs({ first, second }) do
      vim.api.nvim_buf_delete(slot.normal, { force = true })
      if slot.file.bufnr ~= file then
        vim.api.nvim_buf_delete(slot.file.bufnr, { force = true })
      end
    end
  end)

  it("pins matching Git objects, keeps unsaved text authoritative, and saves Diffview hunks", function()
    git("init", "-q")
    git("config", "remote.origin.url", "https://user:fake-password@example.invalid/team/repo.git?fake-token=x")
    local before, after = {}, {}
    for index = 1, 70 do
      before[index], after[index] = "return " .. index, "return " .. index
    end
    after[8], after[55] = "new value " .. string.rep("x", 65536), "unrelated edit"
    vim.fn.writefile(before, checkout .. "/old.lua")
    git("add", "old.lua")
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "base")
    local commit, blob = git("rev-parse", "HEAD"), git("rev-parse", "HEAD:old.lua")

    local scope = assert(await(function(done)
      Api.resolve_scope(checkout, done)
    end))
    vim.cmd.edit("old.lua")
    file = vim.api.nvim_get_current_buf()
    local cap = assert(Source.capture(file, 40, 40))
    cap.body, cap.draft = "Review this line", true
    local committed_id = assert(await(function(done)
      Api.create(scope, cap, Api.key(), done)
    end))
    local committed = assert(call("inbox.thread", { thread_id = committed_id })).captures[1]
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
    assert.is_true(Source.compare(thread, "since", 16).changed)
    local unsaved_cap = assert(Source.capture(file, 40, 40))
    unsaved_cap.body, unsaved_cap.draft = "Review unsaved", true
    local unsaved_id = assert(await(function(done)
      Api.create(scope, unsaved_cap, Api.key(), done)
    end))
    local unsaved = assert(call("inbox.thread", { thread_id = unsaved_id })).captures[1]
    assert.are.same("return 'unsaved'\n", Evidence.excerpt(unsaved))
    assert.is_nil(unsaved.provenance.git.exact_commit)
    assert.is_nil(unsaved.provenance.git.exact_blob)

    -- Diffview renamed file hunk capture.
    git("mv", "old.lua", "new.lua")
    vim.fn.writefile(after, checkout .. "/new.lua")
    git("add", "new.lua")
    local index_blob = git("rev-parse", ":0:new.lua")
    local left = vim.api.nvim_create_buf(false, true)
    local right = vim.api.nvim_create_buf(false, true)
    vim.api.nvim_buf_set_lines(left, 0, -1, false, before)
    vim.api.nvim_buf_set_lines(right, 0, -1, false, after)
    local adapter = { ctx = { toplevel = checkout } }
    package.loaded["diffview.lib"] = {
      get_current_view = function()
        return {
          cur_entry = {
            layout = {
              a = { file = { bufnr = left, path = "old.lua", rev = { commit = commit }, adapter = adapter } },
              b = { file = { bufnr = right, path = "new.lua", rev = { stage = 0 }, adapter = adapter } },
            },
          },
        }
      end,
    }
    local ok, diff_capture, failure = pcall(Source.capture, right, 8, 8)
    package.loaded["diffview.lib"] = diffview_lib
    vim.api.nvim_buf_delete(left, { force = true })
    vim.api.nvim_buf_delete(right, { force = true })
    assert(ok, diff_capture)
    assert(diff_capture, failure)
    diff_capture.body, diff_capture.draft = "Review the renamed file", true
    local diff_id = assert(await(function(done)
      Api.create(scope, diff_capture, Api.key(), done)
    end))
    local detail = assert(call("inbox.thread", { thread_id = diff_id }))
    assert.are.same(2, #detail.captures)
    assert.are.same(after[8] .. "\n", Evidence.excerpt(detail.captures[1]))
    local patch = detail.captures[2]
    assert.are.same("diff", patch.kind)
    assert.matches("--- a/old.lua\n+++ b/new.lua", patch.data, 1, true)
    assert.matches("-return 8\n+new value", patch.data, 1, true)
    assert.is_nil(patch.data:find("unrelated edit", 1, true))
    assert.are.same(commit, patch.provenance.base_revision)
    assert.are.same(index_blob, patch.provenance.git.new_blob)
    vim.cmd("Commentry inbox " .. diff_id)
    displayed("Review the renamed file")
    local src_buf = vim.fn.bufnr("commentry://source")
    assert.matches(
      "Captured Diffview hunk",
      table.concat(vim.api.nvim_buf_get_lines(src_buf, 0, -1, false), "\n"),
      1,
      true
    )
  end)
end)
