---@module 'luassert'
local Api = require("commentry.inbox.api")
local Evidence = require("commentry.inbox.evidence")
local Source = require("commentry.inbox.source")

describe("Diffview inbox capture", function()
  local root, directory, lib, buffers, origin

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

  local function git(args)
    local argv = { "git", "-C", root }
    vim.list_extend(argv, args)
    local result = vim.system(argv, { text = true }):wait()
    assert.are.same(0, result.code, result.stderr)
    return vim.trim(result.stdout)
  end

  local function key(buf, mode, lhs)
    for _, map in ipairs(vim.api.nvim_buf_get_keymap(buf, mode)) do
      if map.lhs:lower() == lhs:lower() then
        return map.callback
      end
    end
    error("Missing mapping " .. lhs)
  end

  before_each(function()
    root = vim.fn.tempname()
    vim.fn.mkdir(root, "p")
    root = vim.uv.fs_realpath(root)
    directory = vim.env.COMMENTRY_INBOX_DIR
    vim.env.COMMENTRY_INBOX_DIR = root .. "/inbox"
    Api.clear_scope()
    lib = package.loaded["diffview.lib"]
    origin = vim.api.nvim_get_current_buf()
    buffers = {}
    git({ "init", "-q" })
    vim.fn.writefile({ "before", "old code", "after" }, root .. "/old.lua")
    git({ "add", "old.lua" })
    git({ "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "baseline" })
    local revision = git({ "rev-parse", "HEAD" })
    local layout = {}
    for _, side in ipairs({ "a", "b" }) do
      local buf = vim.api.nvim_create_buf(false, true)
      buffers[#buffers + 1] = buf
      vim.api.nvim_buf_set_name(buf, "diffview://test/" .. side .. "/virtual.lua")
      vim.api.nvim_buf_set_lines(buf, 0, -1, false, { "before", side == "a" and "old code" or "new code", "after" })
      vim.bo[buf].buftype = "nowrite"
      layout[side] = {
        file = {
          bufnr = buf,
          path = side == "a" and "old.lua" or "new.lua",
          rev = side == "a" and { commit = revision } or { stage = 0 },
          adapter = { ctx = { toplevel = root } },
        },
      }
    end
    git({ "mv", "old.lua", "new.lua" })
    vim.fn.writefile({ "before", "new code", "after" }, root .. "/new.lua")
    git({ "add", "new.lua" })
    package.loaded["diffview.lib"] = {
      get_current_view = function()
        return { cur_entry = { path = "new.lua", layout = layout } }
      end,
    }
    vim.api.nvim_win_set_buf(0, buffers[1])
  end)

  after_each(function()
    vim.cmd.stopinsert()
    package.loaded["diffview.lib"] = lib
    vim.api.nvim_win_set_buf(0, vim.api.nvim_buf_is_valid(origin) and origin or vim.api.nvim_create_buf(true, false))
    for _, buf in ipairs(buffers) do
      if vim.api.nvim_buf_is_valid(buf) then
        vim.api.nvim_buf_delete(buf, { force = true })
      end
    end
    Api.clear_scope()
    vim.env.COMMENTRY_INBOX_DIR = directory
    vim.fn.delete(root, "rf")
  end)

  it("saves both displayed sides to the shared inbox with their real paths and revisions", function()
    local Diffview = require("commentry.diffview")
    require("commentry.config").setup({})
    for _, buf in ipairs(buffers) do
      require("commentry.commands").attach(buf)
    end
    vim.api.nvim_win_set_cursor(0, { 2, 0 })
    key(buffers[1], "n", "mc")()
    local composer = vim.api.nvim_get_current_buf()
    vim.api.nvim_buf_set_lines(composer, 0, -1, false, { "Why remove this?" })
    key(composer, "n", "<C-S>")()
    assert.is_true(vim.wait(8000, function()
      return vim.api.nvim_get_current_buf() == buffers[1]
    end))
    local scope = assert(await(function(done)
      Api.resolve_scope(root, done)
    end))
    local synced = assert(await(function(done)
      Api.sync(scope, {}, done)
    end))
    assert.are.same(1, #synced.threads)
    local first = synced.threads[1]
    local detail = assert(await(function(done)
      Api.thread(first.id, nil, done)
    end))
    local source = Evidence.source(detail.captures[1])
    assert.are.same("old.lua", source.path)
    assert.are.same("old code", source.lines[2])
    assert.are.same("diffview:a", source.origin)
    assert.are.same(git({ "rev-parse", "HEAD" }), source.git.revision)
    assert.are.same("Why remove this?", detail.messages[1].body)

    vim.api.nvim_win_set_buf(0, buffers[2])
    local capture = assert(Source.capture(buffers[2], 2, 3))
    capture.body = "Review this range"
    local second = assert(await(function(done)
      Api.create(scope, capture, Api.key(), done)
    end))
    local second_detail = assert(await(function(done)
      Api.thread(second, nil, done)
    end))
    local saved = Evidence.source(second_detail.captures[1])
    assert.are.same("new.lua", saved.path)
    assert.are.same(":0", saved.git.revision)
    assert.are.same(git({ "rev-parse", ":0:new.lua" }), saved.git.blob)
    assert.are.same(3, saved.last)

    Diffview.refresh()
    local ns = vim.api.nvim_create_namespace("commentry.inbox.locations")
    assert.is_true(vim.wait(8000, function()
      return #vim.api.nvim_buf_get_extmarks(buffers[1], ns, 0, -1, {}) > 0
        and #vim.api.nvim_buf_get_extmarks(buffers[2], ns, 0, -1, {}) > 0
    end))
    local function preview(buf)
      for _, mark in ipairs(vim.api.nvim_buf_get_extmarks(buf, ns, 0, -1, { details = true })) do
        if mark[4].virt_lines then
          local text = {}
          for _, line in ipairs(mark[4].virt_lines) do
            for _, chunk in ipairs(line) do
              text[#text + 1] = chunk[1]
            end
          end
          return table.concat(text, "\n")
        end
      end
    end
    assert.is_truthy(preview(buffers[1]):find("Why remove this?", 1, true))
    assert.is_truthy(preview(buffers[2]):find("Review this range", 1, true))
    local signs = {}
    for _, mark in ipairs(vim.api.nvim_buf_get_extmarks(buffers[2], ns, 0, -1, { details = true })) do
      if mark[4].sign_text then
        signs[mark[2] + 1] = vim.trim(mark[4].sign_text)
      end
    end
    assert.are.same("╭", signs[2])
    assert.are.same("╰", signs[3])

    -- Two topics on one line keep separate cards.
    capture.body = "Another independent question"
    assert(await(function(done)
      Api.create(scope, capture, Api.key(), done)
    end))
    Diffview.refresh()
    assert.is_true(vim.wait(8000, function()
      return (preview(buffers[2]) or ""):find("Another independent question", 1, true) ~= nil
    end))
    local cards = preview(buffers[2])
    local _, occurrences = cards:gsub("Review this range", "")
    assert.are.same(1, occurrences)

    -- Sending transitions draft to open before replies can be added.
    assert.are.same("draft", first.status)
    assert(await(function(done)
      Api.call("deliveries.send", { thread_id = first.id, key = Api.key() }, done)
    end))
    assert(await(function(done)
      Api.reply(first.id, "The replacement handles retries.", Api.key(), done)
    end))
    Diffview.refresh()
    assert.is_true(vim.wait(8000, function()
      return (preview(buffers[1]) or ""):find("The replacement handles retries.", 1, true) ~= nil
    end))
    assert(await(function(done)
      Api.resolve(first.id, true, Api.key(), done)
    end))
    local resolved = assert(await(function(done)
      Api.thread(first.id, nil, done)
    end))
    assert.are.same("resolved", resolved.thread.status)
    Diffview.refresh()
    assert.is_true(vim.wait(8000, function()
      return #vim.api.nvim_buf_get_extmarks(buffers[1], ns, 0, -1, {}) == 0
    end))
  end)

  it("rejects absent diff sides and never treats a scratch name as a source path", function()
    local Diffview = require("commentry.diffview")
    local context = Diffview.current_file_context(buffers[1])
    context.file.nulled = true
    assert.is_nil(Diffview.capture(buffers[1], 1, 1))
    assert.is_nil(Source.capture(buffers[1], 1, 1))
  end)
end)
