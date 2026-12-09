---@module 'luassert'

describe("commentry.diagnostics", function()
  local original_diagnostics
  local original_config
  local original_diffview
  local original_log
  local original_cmd
  local original_set_lines
  local original_open_win

  local original_inbox_dir
  local original_commentry_host
  local original_executor_host
  local temp_dir

  before_each(function()
    original_diagnostics = package.loaded["commentry.diagnostics"]
    original_config = package.loaded["commentry.config"]
    original_diffview = package.loaded["commentry.diffview"]
    original_log = package.loaded["commentry.log"]
    original_cmd = vim.cmd
    original_set_lines = vim.api.nvim_buf_set_lines
    original_open_win = vim.api.nvim_open_win
    original_inbox_dir = vim.env.COMMENTRY_INBOX_DIR
    original_commentry_host = vim.env.COMMENTRY_EXECUTOR_HOST
    original_executor_host = vim.env.EXECUTOR_HOST
    temp_dir = vim.fn.tempname()
    vim.fn.mkdir(temp_dir, "p")
    vim.env.COMMENTRY_INBOX_DIR = temp_dir
    vim.env.COMMENTRY_EXECUTOR_HOST = nil
    vim.env.EXECUTOR_HOST = nil
    package.loaded["commentry.diagnostics"] = nil
  end)

  after_each(function()
    package.loaded["commentry.diagnostics"] = original_diagnostics
    package.loaded["commentry.config"] = original_config
    package.loaded["commentry.diffview"] = original_diffview
    package.loaded["commentry.log"] = original_log
    vim.cmd = original_cmd
    vim.api.nvim_buf_set_lines = original_set_lines
    vim.api.nvim_open_win = original_open_win
    vim.env.COMMENTRY_INBOX_DIR = original_inbox_dir
    vim.env.COMMENTRY_EXECUTOR_HOST = original_commentry_host
    vim.env.EXECUTOR_HOST = original_executor_host
    vim.fn.delete(temp_dir, "rf")
    package.loaded["commentry.diagnostics"] = nil
  end)

  it("dumps logging, inbox connection and Diffview state", function()
    package.loaded["commentry.config"] = {
      log = { level = "info", sink = "echo" },
    }
    package.loaded["commentry.diffview"] = {
      debug_state = function()
        return { attached = true, bufnr = 12 }
      end,
    }
    package.loaded["commentry.log"] = {
      info = function() end,
    }

    local Diagnostics = require("commentry.diagnostics")
    local text = Diagnostics.dump()

    assert.is_truthy(text:find("commentry.nvim diagnostics", 1, true))
    assert.is_truthy(text:find("log.level=info", 1, true))
    assert.is_truthy(text:find("inbox.executor=", 1, true))
    assert.is_truthy(text:find("inbox.executor_host=default (executor_default)", 1, true))
    assert.is_truthy(text:find("runtime.commentry=", 1, true))
    assert.is_truthy(text:find("diffview.attached=true", 1, true))
  end)

  it("includes pinned Executor host and source in diagnostics dump", function()
    vim.fn.writefile({ '{"version":1,"host":"https://executor.example.com"}' }, temp_dir .. "/host.json")
    package.loaded["commentry.config"] = {}
    package.loaded["commentry.log"] = { info = function() end }

    local Diagnostics = require("commentry.diagnostics")
    local text = Diagnostics.dump()

    assert.is_truthy(text:find("inbox.executor_host=https://executor.example.com (file)", 1, true))
  end)

  it("opens diagnostics in a scratch buffer", function()
    local opened = false
    local written_lines = nil
    vim.cmd = function(cmd)
      if cmd == "new" then
        opened = true
      end
    end
    vim.api.nvim_buf_set_lines = function(_, _, _, _, lines)
      written_lines = lines
    end

    package.loaded["commentry.config"] = {}
    package.loaded["commentry.log"] = { info = function() end }

    local Diagnostics = require("commentry.diagnostics")
    Diagnostics.open()

    assert.is_true(opened)
    assert.is_true(type(written_lines) == "table" and #written_lines > 0)
  end)

  it("opens diagnostics in a floating window when configured", function()
    local opened_float = false
    local written_lines = nil
    vim.api.nvim_open_win = function(_, _, opts)
      opened_float = opts.relative == "editor"
      return 1
    end
    vim.api.nvim_buf_set_lines = function(_, _, _, _, lines)
      written_lines = lines
    end

    package.loaded["commentry.config"] = { diagnostics = { open_style = "float" } }
    package.loaded["commentry.log"] = { info = function() end }

    local Diagnostics = require("commentry.diagnostics")
    Diagnostics.open()

    assert.is_true(opened_float)
    assert.is_true(type(written_lines) == "table" and #written_lines > 0)
  end)
end)
