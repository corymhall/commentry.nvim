---@module 'luassert'
local Evidence = require("commentry.inbox.v2_evidence")
local Source = require("commentry.inbox.source")
local Store = require("commentry.inbox.store")
local V2 = require("commentry.inbox.v2")
local repository = vim.uv.cwd()

describe("bound project inbox workflow", function()
  local checkout, env, cwd, chooser, file, db, details, call, diffview_lib, locations

  local function git(...)
    local argv = vim.list_extend({ "git", "-C", checkout }, { ... })
    local result = vim.system(argv, { text = true }):wait()
    assert.are.same(0, result.code, result.stderr)
    return vim.trim(result.stdout)
  end

  local function select_target(scope)
    assert(Store.command({
      "agent",
      "--project",
      checkout,
      "workspace-target",
      "--workspace",
      scope.workspace,
      "--project-id",
      scope.project_id,
      "select",
      "fixture/session/123",
    }))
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
    checkout, cwd, chooser = vim.fn.tempname(), vim.uv.cwd(), vim.ui.select
    details, call, locations, diffview_lib = V2.details, V2.call, V2.locations, package.loaded["diffview.lib"]
    vim.fn.mkdir(checkout, "p")
    checkout = assert(vim.uv.fs_realpath(checkout))
    db = checkout .. "/workspace.sqlite"
    env = {}
    local bin = checkout .. "/bin"
    vim.fn.mkdir(bin, "p")
    -- Give each case its own executable path so it opens a fresh MCP connection.
    local shim = vim.fn.shellescape(repository .. "/tests/fixtures/executor")
    vim.fn.writefile({ "#!/bin/sh", "exec " .. shim .. ' "$@"' }, bin .. "/executor")
    vim.fn.writefile({ "#!/bin/sh", "exec " .. shim .. ' rex "$@"' }, bin .. "/rex")
    vim.fn.setfperm(bin .. "/executor", "rwx------")
    vim.fn.setfperm(bin .. "/rex", "rwx------")
    for k, value in pairs({
      PATH = bin .. ":" .. vim.env.PATH,
      XDG_STATE_HOME = checkout .. "/state",
      COMMENTRY_INBOX_DIR = checkout .. "/original",
      COMMENTRY_V2_FIXTURE_DB = db,
      COMMENTRY_V2_FIXTURE_MCP_LOG = db .. ".mcp",
      COMMENTRY_V2_FIXTURE_MCP_TRACE = db .. ".trace",
      COMMENTRY_V2_FIXTURE_CLI_TRACE = db .. ".cli",
      COMMENTRY_V2_FIXTURE_LOSE_CLAIM_REPLY = "",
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
    V2.details, V2.call, V2.locations, package.loaded["diffview.lib"] = details, call, locations, diffview_lib
    vim.cmd.cd(vim.fn.fnameescape(cwd))
    for k, value in pairs(env) do
      vim.env[k] = value ~= vim.NIL and value or nil
    end
    vim.fn.delete(checkout, "rf")
  end)

  it("creates a repository project on first save and keeps linked worktrees separate", function()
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
    local workspace = assert(V2.automatic(checkout, false))
    assert.is_nil(workspace.project_id)
    vim.cmd("Commentry inbox")
    assert.is_nil(V2.lookup(checkout))
    assert.is_nil(assert(V2.automatic(checkout, false)).project_id)
    mapped(vim.fn.bufnr("commentry://inbox"), "n")
    save("Main worktree conversation")
    displayed("Main worktree conversation")
    local main = assert(V2.lookup(checkout))
    mapped(vim.fn.bufnr("commentry://inbox"), "q")
    vim.cmd.cd(vim.fn.fnameescape(linked))
    vim.cmd("Commentry inbox")
    mapped(vim.fn.bufnr("commentry://inbox"), "n")
    save("Linked worktree conversation")
    displayed("Linked worktree conversation")
    local topic = assert(V2.lookup(linked))
    assert.are.same(main.project_id, topic.project_id)
    assert.are_not.same(main.worktree_id, topic.worktree_id)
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

  it("captures, edits, sends and answers a v2 thread through the existing controls", function()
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
    assert.is_true(vim.wait(8000, function()
      return #vim.api.nvim_buf_get_extmarks(file, ns, 0, -1, {}) > 0
    end))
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
    vim.cmd("Commentry inbox " .. id)
    displayed("Reproduced.")
    local saved = assert(V2.call(scope, "requests.get", { request_id = item.request_id }))
    assert.are.same("completed", saved.state)
    assert.are.same(request.id, saved.id)
  end)

  it("pins unbound code and bound register captures, preserving rejected drafts and captured bytes", function()
    vim.cmd("Commentry inbox bind")
    local scope = assert(V2.lookup(checkout))
    assert(V2.unbind(checkout))
    vim.fn.writefile({ "original code" }, checkout .. "/example.lua")
    vim.cmd.edit("example.lua")
    file = vim.api.nvim_get_current_buf()
    vim.cmd("Commentry comment")
    local composer = vim.api.nvim_get_current_buf()
    assert(V2.bind(checkout, scope))
    save("Review the original file")
    assert.are.same(composer, vim.api.nvim_get_current_buf())
    assert.are.same({ "Review the original file" }, vim.api.nvim_buf_get_lines(composer, 0, -1, false))
    assert.are.same(0, #assert(V2.call(scope, "threads.list", { project_id = scope.project_id })).items)
    vim.api.nvim_buf_set_lines(file, 0, -1, false, { "changed code" })
    assert(V2.unbind(checkout))
    mapped(composer, "<CR>")
    local discovered = assert(V2.lookup(checkout))
    assert.are_not.same(scope.project_id, discovered.project_id)
    local created = assert(V2.call(discovered, "threads.list", { project_id = discovered.project_id }))
    assert.are.same(1, #created.items)
    assert.are.same("original code\n", Evidence.excerpt(evidence(discovered, created.items[1].id)[1]))

    assert(V2.bind(checkout, scope))
    local register = vim.fn.getreginfo("a")
    vim.fn.setreg("a", { "original copied text" }, "l")
    vim.cmd("Commentry capture-text a")
    composer = vim.api.nvim_get_current_buf()
    vim.fn.setreg("a", register)
    assert(V2.unbind(checkout))
    save("Review the original register")
    assert.are.same(composer, vim.api.nvim_get_current_buf())
    assert.are.same({ "Review the original register" }, vim.api.nvim_buf_get_lines(composer, 0, -1, false))
    assert(V2.bind(checkout, scope))
    mapped(composer, "<CR>")
    local catalog = assert(V2.call(scope, "threads.list", { project_id = scope.project_id }))
    assert.are.same(1, #catalog.items)
    assert.are.same("original copied text\n", Evidence.excerpt(evidence(scope, catalog.items[1].id)[1]))
  end)

  it("disables source navigation while the selected thread's history is delayed or fails", function()
    vim.cmd("Commentry inbox bind")
    local function make_capture(path, body)
      vim.fn.writefile({ path .. " example" }, checkout .. "/" .. path)
      vim.cmd.edit(path)
      local capture = assert(Source.capture(vim.api.nvim_get_current_buf(), 1, 1))
      capture.body = body
      return assert(Store.create(capture))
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
    V2.details = function(scope, thread, members, prefetched, current, done)
      if thread.id == second then
        pending = done
      else
        details(scope, thread, members, prefetched, current, done)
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
    mapped(list, "gf")
    assert.are.same(list_win, vim.api.nvim_get_current_win())
    V2.details = details
    vim.api.nvim_exec_autocmds("CursorMoved", { buffer = list })
    assert.is_true(
      vim.wait(8000, function()
        return vim.fn.bufwinid(source) > 0
      end),
      "The second thread's source did not appear"
    )
    mapped(list, "gf")
    assert.are.same(other_file, vim.api.nvim_get_current_buf())
    vim.api.nvim_set_current_win(list_win)
    mapped(list, "q")
    vim.api.nvim_buf_delete(other_file, { force = true })
  end)

  it("keeps the catalog usable while superseding delayed or failed conversation pages", function()
    vim.cmd("Commentry inbox bind")
    local scope = assert(V2.lookup(checkout))
    local slow = assert(Store.create({ project = checkout, body = "First slow message", title = "Long conversation" }))
    for index = 1, 25 do
      assert(
        V2.call(scope, "messages.post", { thread_id = slow, key = "long-page-" .. index, body = "Later " .. index })
      )
    end
    assert(Store.create({ project = checkout, body = "Short reply", title = "Short conversation" }))
    local later
    V2.call = function(selected, route, input, done)
      if route == "messages.list" and input.thread_id == slow and done then
        later = done
        return
      end
      return call(selected, route, input, done)
    end
    vim.cmd("Commentry inbox " .. slow)
    assert.is_true(vim.wait(8000, function()
      return later ~= nil
    end))
    local list = vim.fn.bufnr("commentry://inbox")
    local win = vim.fn.bufwinid(list)
    local function select_title(title)
      for row, line in ipairs(vim.api.nvim_buf_get_lines(list, 0, -1, false)) do
        if line:find(title, 1, true) then
          vim.api.nvim_set_current_win(win)
          vim.api.nvim_win_set_cursor(win, { row, 0 })
          vim.api.nvim_exec_autocmds("CursorMoved", { buffer = list })
          return
        end
      end
      error("catalog did not list " .. title)
    end
    local obsolete = later
    select_title("Short reply")
    displayed("Short reply")
    obsolete(nil, "obsolete failure")
    displayed("Short reply")
    later = nil
    select_title("First slow message")
    assert.is_true(vim.wait(8000, function()
      return later ~= nil
    end))
    later(nil, "second page failed")
    displayed("Unable to load conversation")
    select_title("Short reply")
    displayed("Short reply")
  end)

  it("loads only the selected Diffview path and keeps each file's cards across slow switches", function()
    vim.cmd("Commentry inbox bind")
    local scope = assert(V2.lookup(checkout))
    local Locations = require("commentry.inbox.locations")
    local function make_capture(path, body)
      vim.fn.writefile({ path .. " content" }, checkout .. "/" .. path)
      vim.cmd.edit(path)
      local buf = vim.api.nvim_get_current_buf()
      local capture = assert(Source.capture(buf, 1, 1))
      capture.body = body
      local id = assert(Store.create(capture))
      local scratch = vim.api.nvim_create_buf(false, true)
      vim.bo[scratch].buftype = "nowrite"
      vim.api.nvim_buf_set_lines(scratch, 0, -1, false, capture.source.lines)
      return {
        file = { bufnr = scratch, path = path, adapter = { ctx = { toplevel = checkout } } },
        normal = buf,
        id = id,
      }
    end
    local unrelated = make_capture("unrelated.lua", "Unrelated project evidence")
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
    V2.locations = function(scope, project, path, done)
      paths[#paths + 1] = path
      local n = #paths
      locations(scope, project, path, function(rows, err)
        callbacks[n] = function()
          done(rows, err)
        end
      end)
    end
    local diffview = require("commentry.diffview")
    local ns = vim.api.nvim_create_namespace("commentry.inbox.locations")
    local function select(slot)
      entry.layout.b = slot
      vim.api.nvim_win_set_buf(0, slot.file.bufnr)
      diffview.refresh()
    end
    local function has_card(buf, text)
      local marks = vim.api.nvim_buf_get_extmarks(buf, ns, 0, -1, { details = true })
      return vim.inspect(marks):find(text, 1, true) ~= nil
    end
    select(first)
    select(second)
    assert.are.same({ "first.lua", "second.lua" }, paths)
    assert.is_true(vim.wait(8000, function()
      return callbacks[1] ~= nil and callbacks[2] ~= nil
    end))
    callbacks[2]()
    assert.is_true(has_card(second.file.bufnr, "Second file card"))
    assert.is_true(has_card(second.normal, "Second file card"), "A scoped read should redraw the loaded normal buffer")
    vim.api.nvim_buf_clear_namespace(second.normal, ns, 0, -1)
    vim.api.nvim_win_set_buf(0, second.normal)
    assert.is_true(has_card(second.normal, "Second file card"), "BufEnter should use the cached path")
    vim.api.nvim_exec_autocmds("TextChanged", { buffer = second.normal })
    assert.are.same(2, #paths, "Editing a buffer should not query Executor")
    local candidate
    Locations.choose_at_cursor(function(thread)
      candidate = thread.id
    end)
    assert.are.same(second.id, candidate)
    assert(V2.unbind(checkout))
    vim.api.nvim_exec_autocmds("BufEnter", { buffer = second.normal })
    assert.is_false(has_card(second.normal, "Second file card"), "A path cache must not survive a binding change")
    assert(V2.bind(checkout, scope))
    vim.api.nvim_exec_autocmds("BufEnter", { buffer = second.normal })
    callbacks[1]()
    assert.is_true(has_card(second.normal, "Second file card"))
    select(first)
    assert.is_true(
      has_card(first.file.bufnr, "First file card"),
      "The first file's cached cards should render before its read"
    )
    assert.is_true(vim.wait(8000, function()
      return callbacks[3] ~= nil
    end))
    local queried = {}
    for _, line in ipairs(vim.fn.readfile(db .. ".trace")) do
      local packet = vim.json.decode(line)
      if packet.tool == "v2.threads.locations" then
        queried[#queried + 1] = assert(packet.input.path, "Unfiltered location read")
      end
    end
    table.sort(queried)
    assert.are.same({ "first.lua", "first.lua", "second.lua" }, queried)

    local resolved = assert(V2.call(scope, "threads.resolve", {
      thread_id = first.id,
      resolved = true,
      key = "resolve-first",
    }))
    Locations.refresh_project(checkout, scope, resolved.cursor)
    assert.are.same({ "first.lua", "second.lua", "first.lua", "first.lua" }, paths)
    assert.is_true(vim.wait(8000, function()
      return callbacks[4] ~= nil
    end))
    callbacks[4]()
    callbacks[3]() -- Older unresolved result must not override the current path.
    assert.is_false(has_card(first.file.bufnr, "First file card"))
    assert.is_false(has_card(first.normal, "First file card"))
    assert.is_true(has_card(second.normal, "Second file card"))

    vim.api.nvim_win_set_buf(0, unrelated.normal)
    assert.are.same("unrelated.lua", paths[5], "Entering an uncached file should request just that path")
    assert.is_true(vim.wait(8000, function()
      return callbacks[5] ~= nil
    end))
    callbacks[5]()
    assert.is_true(has_card(unrelated.normal, "Unrelated project evidence"))

    assert(V2.unbind(checkout))
    vim.api.nvim_win_set_buf(0, second.normal)
    assert.is_false(
      has_card(second.normal, "Second file card"),
      "An old workspace must not leak into an unbound buffer"
    )
    for _, slot in ipairs({ first, second, unrelated }) do
      vim.api.nvim_buf_delete(slot.normal, { force = true })
      if slot.file.bufnr ~= file then
        vim.api.nvim_buf_delete(slot.file.bufnr, { force = true })
      end
    end
  end)

  it("reloads the other file when an inline draft edit affects two cached paths", function()
    vim.cmd("Commentry inbox bind")
    local scope = assert(V2.lookup(checkout))
    local function artifact(path, line)
      vim.fn.writefile({ line }, checkout .. "/" .. path)
      return {
        name = path,
        media_type = "text/plain; excerpt=1",
        encoding = "text",
        data = line .. "\n",
        path = path,
        first_line = 1,
      }
    end
    assert(V2.call(scope, "threads.capture", {
      key = "two-draft-paths",
      project_id = scope.project_id,
      title = "Draft",
      pending = true,
      message = { body = "Old draft preview" },
      evidence = {
        { artifact = artifact("first.lua", "return 1"), start = 0, ["end"] = 9 },
        { artifact = artifact("second.lua", "return 2"), start = 0, ["end"] = 9 },
      },
    }))
    local locations = require("commentry.inbox.locations")
    local function preview(buf, expected)
      local namespace = vim.api.nvim_get_namespaces()["commentry.inbox.locations"]
      assert.is_true(
        vim.wait(8000, function()
          local marks = vim.api.nvim_buf_get_extmarks(buf, namespace, 0, -1, { details = true })
          return vim.inspect(marks):find(expected, 1, true) ~= nil
        end),
        "No code card shows " .. expected
      )
    end
    vim.cmd.edit("second.lua")
    local second = vim.api.nvim_get_current_buf()
    locations.refresh_path(checkout, scope, "second.lua")
    preview(second, "Old draft preview")
    vim.cmd.edit("first.lua")
    file = vim.api.nvim_get_current_buf()
    locations.refresh_path(checkout, scope, "first.lua")
    preview(file, "Old draft preview")
    vim.api.nvim_win_set_cursor(0, { 1, 0 })
    require("commentry.inbox").edit()
    save("Updated draft preview")
    preview(file, "Updated draft preview")
    vim.api.nvim_set_current_buf(second)
    preview(second, "Updated draft preview")
    vim.api.nvim_buf_delete(second, { force = true })
  end)

  it("shows expiry without a feed event and retries only the saved request on t", function()
    vim.cmd("Commentry inbox bind")
    local scope = assert(V2.lookup(checkout))
    local id = assert(Store.create({ project = checkout, body = "Original request", pending = true }))
    local request = assert(V2.call(scope, "requests.send", { thread_id = id, key = "send-before-expiry" }))
    assert(V2.call(scope, "messages.post", { thread_id = id, key = "later-note", body = "Later unsent note" }))
    select_target(scope)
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
    local existing = assert(Store.create({ project = checkout, body = "Eligible saved queue" }))
    local fresh = assert(Store.create({ project = checkout, body = "Eligible draft", pending = true }))
    local resolved = assert(Store.create({ project = checkout, body = "Resolved saved queue" }))
    local steering = assert(Store.create({ project = checkout, body = "Saved steer" }))
    local existing_request = assert(V2.call(scope, "requests.send", { thread_id = existing, key = "existing" }))
    local resolved_request = assert(V2.call(scope, "requests.send", { thread_id = resolved, key = "resolved" }))
    assert(V2.call(scope, "threads.resolve", { thread_id = resolved, resolved = true, key = "resolve" }))
    select_target(scope)
    local session = assert(V2.call(scope, "sessions.register", {
      key = "batch-session",
      host = assert(vim.uv.os_gethostname()),
      runtime = "codex",
      external_id = "fixture/session/123",
    }))
    local steer_request = assert(V2.call(scope, "requests.send", {
      thread_id = steering,
      key = "steer",
      mode = "steer",
      recipient_session_id = session.id,
    }))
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
    assert.is_nil(routes["v2.requests.pending"], "staging knows which existing requests are dispatchable")
    assert.is_nil(routes["v2.requests.claim"])
    local notification = vim.fn.readfile(db .. ".delivery")
    local sent = vim.json.decode(notification[#notification]).items
    local delivered = {}
    for _, item in ipairs(sent) do
      delivered[item.thread_id] = item.request_id
    end
    assert.are.same(2, #sent)
    assert.are.same(existing_request.id, delivered[existing])
    assert.is_string(delivered[fresh])
    for _, request in ipairs({ resolved_request, steer_request }) do
      local saved = assert(V2.call(scope, "requests.get", { request_id = request.id }))
      assert.are.same(vim.NIL, saved.attempt)
    end
  end)

  it("does not count a claimed request as queued when Send All has no selected agent", function()
    vim.cmd("Commentry inbox bind")
    local scope = assert(V2.lookup(checkout))
    local thread = assert(Store.create({ project = checkout, body = "Already claimed queue work", pending = true }))
    local req = assert(V2.call(scope, "requests.send", { thread_id = thread, key = "send-existing-claim" }))
    local claim = assert(V2.call(scope, "requests.claim", {
      request_id = req.id,
      key = "claim-outside-rex",
    }))
    local receipt = assert(Store.command({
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
    }))
    assert.are.same({ 0, 0, 1 }, { receipt.sent, receipt.queued, receipt.skipped })
    local saved = assert(V2.call(scope, "requests.get", { request_id = req.id }))
    assert.are.same(claim.attempt.id, saved.attempt.id)
    assert.are.same(claim.attempt.generation, saved.attempt.generation)
    for _, line in ipairs(vim.fn.readfile(db .. ".trace")) do
      assert.are_not.same("v2.requests.claim_batch", vim.json.decode(line).tool)
    end
    assert.is_nil(vim.uv.fs_stat(db .. ".delivery"))
  end)

  it("does not redispatch a claim committed before its reply was lost", function()
    vim.cmd("Commentry inbox bind")
    local scope = assert(V2.lookup(checkout))
    local id = assert(Store.create({ project = checkout, body = "Commit before disconnect" }))
    local request = assert(V2.call(scope, "requests.send", { thread_id = id, key = "lost-claim-request" }))
    select_target(scope)
    local marker = db .. ".lost"
    vim.env.COMMENTRY_V2_FIXTURE_LOSE_CLAIM_REPLY = marker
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
      "dispatch",
    }
    local interrupted = assert(Store.command(args))
    assert.are.same({ 0, 1 }, { interrupted.sent, interrupted.failed })
    local claimed = vim.json.decode(vim.fn.readfile(marker)[1]).items[1]
    assert.are.same(request.id, claimed.request_id)
    local before = assert(V2.call(scope, "requests.get", { request_id = request.id })).attempt
    assert.are.same(claimed.attempt_id, before.id)
    assert.are.same("active", before.status)
    assert.are.same(vim.NIL, before.received_at)
    assert.are.same(0, assert(Store.command(args)).sent)
    assert.are.same(before, assert(V2.call(scope, "requests.get", { request_id = request.id })).attempt)
    assert.is_nil(vim.uv.fs_stat(db .. ".delivery"))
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
    select_target(scope)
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
    local function resume_from_elsewhere(command)
      local result = vim
        .system({ "sh", "-c", command or resume }, { cwd = repository, env = { COMMENTRY_INBOX_DIR = "" }, text = true })
        :wait()
      assert.are.same(0, result.code, result.stderr)
      return vim.json.decode(result.stdout).result
    end
    local function resumes()
      return #vim.tbl_filter(function(line)
        return vim.json.decode(line).command == "resume"
      end, vim.fn.readfile(db .. ".cli"))
    end
    local other = assert(V2.call(scope, "projects.create", { key = "other-resume-project", name = "Other" }))
    local mismatched, replacements = resume:gsub(vim.pesc(scope.project_id), other.id)
    assert.are.same(1, replacements)
    assert.are.same(0, resume_from_elsewhere(mismatched).sent)
    assert.are.same(0, resumes(), "a different bound project must fail before calling Executor")
    local resumed = assert(resume_from_elsewhere())
    assert.are.same(1, resumes())
    assert.are.same(1, resumed.sent)
    assert.are.same(1, resumed.skipped)
    local notice = vim.fn.readfile(db .. ".delivery")
    local item = vim.json.decode(notice[#notice]).items[1]
    assert.are.same(first < second and second or first, item.thread_id)
    local request = assert(V2.call(scope, "requests.get", { request_id = item.request_id }))
    assert.are.same(item.attempt_id, request.attempt.id)
    vim.fn.delete(db .. ".delivery")
    assert.are.same(0, assert(resume_from_elsewhere()).sent)
    assert.are.same(1, resumes(), "a consumed local continuation must not call Executor again")
    assert.is_nil(vim.uv.fs_stat(db .. ".delivery"))
  end)

  it("requires explicit acceptance to resume a form approval", function()
    vim.cmd("Commentry inbox bind")
    local scope = assert(V2.lookup(checkout))
    assert(Store.create({ project = checkout, body = "Approve this form" }))
    select_target(scope)
    vim.env.COMMENTRY_V2_FIXTURE_BROWSER = "form"
    local base =
      { "agent", "--project", checkout, "inbox-v2", "--workspace", scope.workspace, "--project-id", scope.project_id }
    local function run(...)
      return assert(Store.command(vim.list_extend(vim.deepcopy(base), { ... })))
    end
    local pause = run("--action", "send-all")
    assert.matches("add --approve", pause.errors[1], 1, true)
    assert.are.same(0, run("--action", "resume-claim", "--resume-id", "fixture-approval").sent)
    assert.is_nil(vim.uv.fs_stat(db .. ".delivery"))
    assert.are.same(1, run("--action", "resume-claim", "--resume-id", "fixture-approval", "--approve").sent)
  end)

  it("does not cancel v2 work that is claimed after the pending list was read", function()
    vim.cmd("Commentry inbox bind")
    local scope = assert(V2.lookup(checkout))
    local id = assert(Store.create({ project = checkout, body = "Claim while removing" }))
    local request = assert(V2.call(scope, "requests.send", { thread_id = id, key = "cancel-race-request" }))
    local attempt, refused
    V2.call = function(selected, route, input, done)
      if route ~= "requests.cancel" then
        return call(selected, route, input, done)
      end
      return call(
        selected,
        "requests.claim",
        { request_id = request.id, key = "cancel-race-claim" },
        function(claim, err)
          attempt = assert(claim, err).attempt
          call(selected, route, input, function(result, failure)
            refused = not result
            done(result, failure)
          end)
        end
      )
    end
    require("commentry.inbox.agent").cancel_v2({ id = id, workspace = scope }, function()
      error("Pending cancellation removed a live claim")
    end)
    assert.is_true(vim.wait(8000, function()
      return refused ~= nil
    end))
    assert.is_true(refused)
    local saved = assert(call(scope, "requests.get", { request_id = request.id }))
    assert.are.same({ "open", attempt.id, "active" }, { saved.state, saved.attempt.id, saved.attempt.status })
  end)

  it("rejects queue mode conflicts and stale handoff attempts", function()
    vim.cmd("Commentry inbox bind")
    local scope = assert(V2.lookup(checkout))
    local thread = assert(Store.create({ project = checkout, body = "Steer-only work" }))
    select_target(scope)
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
