-- Shared state lives in Executor. Local commands handle runtime actions.
local M = {}
local Executor = require("commentry.executor")
local Source = require("commentry.inbox.source")
local V2 = require("commentry.inbox.v2")

function M.directory(opts)
  return (opts and opts.directory) or vim.env.COMMENTRY_INBOX_DIR or (vim.fn.stdpath("data") .. "/commentry/inbox")
end

function M.executable()
  return vim.fn.exepath("commentry")
end

M.executor_executable = Executor.executable

function M.command(args, opts, done)
  local executable = M.executable()
  local function launch(callback)
    if not executable or executable == "" then
      error("Install the local commentry CLI and add it to PATH", 0)
    end
    local argv = vim.list_extend({ executable, "--directory", M.directory(opts) }, args)
    return vim.system(argv, { text = true, timeout = opts and opts.timeout or 40000 }, callback)
  end
  local function decode(result)
    local stderr = vim.trim(result.stderr or "")
    local failure = stderr ~= "" and stderr or ("Local Commentry command failed (exit %s)"):format(result.code)
    local ok, value = pcall(vim.json.decode, result.stdout or "")
    if not ok or type(value) ~= "table" then
      return nil, failure
    end
    if result.code ~= 0 or not value.ok then
      return nil, value.error or failure
    end
    return value.result
  end
  if done then
    local ok, err = pcall(
      launch,
      vim.schedule_wrap(function(result)
        done(decode(result))
      end)
    )
    if not ok then
      vim.schedule(function()
        done(nil, tostring(err))
      end)
    end
    return
  end
  local launched, result = pcall(function()
    return launch():wait()
  end)
  if not launched then
    return nil, tostring(result)
  end
  return decode(result)
end

function M.get_thread(candidate)
  return V2.get(candidate.workspace, candidate.id, candidate.project)
end

function M.create(input, opts)
  local project = Source.project(input.project ~= "" and input.project or nil)
  local scope, err = V2.lookup(project)
  if err then
    return nil, err
  end
  if opts and opts.expected_binding ~= nil and not vim.deep_equal(scope or false, opts.expected_binding) then
    return nil, "Workspace binding changed. Reopen the composer before saving to the new inbox."
  end
  local automatic = not scope
  if automatic then
    scope, err = V2.automatic(project, true)
    if not scope then
      return nil, err
    end
  end
  local id, failure, result = V2.create(scope, input, opts and opts.key or V2.key())
  if id and automatic and scope.checkout then
    local saved, binding_err = V2.save_automatic(project, scope, result)
    if not saved then
      require("commentry.util").warn("Thread saved, but local binding could not be stored: " .. binding_err)
    end
  end
  return id, failure
end

function M.change(thread, input, key)
  return V2.change(thread.workspace, thread, vim.tbl_extend("force", input, { key = key }))
end

return M
