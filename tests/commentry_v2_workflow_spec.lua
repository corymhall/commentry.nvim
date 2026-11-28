---@module 'luassert'
local Store = require("commentry.inbox.store")
local V2 = require("commentry.inbox.v2")
local repository = vim.uv.cwd()

describe("bound project inbox workflow", function()
  local checkout, env, cwd, chooser, file, db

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
      "setup:*|execute:*|call:tools.commentry.v2.*) exec " .. node .. ' "$@";;',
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
    -- Larger than Executor's program limit but small enough for its artifact API.
    for _ = 1, 1024 do
      lines[#lines + 1] = "-- " .. string.rep("x", 64)
    end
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
    local evidence = assert(V2.call(scope, "anchors.evidence", { anchor_ids = request.anchors }))
    assert.are.same(line .. "\n", require("commentry.inbox.v2_evidence").excerpt(evidence[1]))
    assert.is_true(evidence[1].version.data == table.concat(lines, "\n") .. "\n", "the whole displayed file was saved")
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
end)
