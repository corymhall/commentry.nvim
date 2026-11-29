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

local function request(tool, input, opts, done)
  return Executor.call(tool, input, { COMMENTRY_INBOX_DIR = M.directory(opts) }, done)
end

function M.list(project, opts, done)
  return request(
    "list",
    { project = project and project ~= "" and Source.project(project) or nil, inbox = opts and opts.inbox },
    opts,
    done
  )
end

function M.get(id, opts)
  return request("read", { thread = id }, opts)
end

function M.get_thread(candidate)
  if candidate.workspace then
    return V2.get(candidate.workspace, candidate.id, candidate.project)
  end
  return M.get(candidate.id)
end

function M.locations(project)
  local scope, err = V2.lookup(project)
  if err then
    return nil, err
  end
  if scope then
    return V2.locations(scope, project)
  end
  return M.list(project)
end

function M.create(input, opts)
  input = input or {}
  local project = Source.project(input.project ~= "" and input.project or nil)
  if not input.inbox and not (opts and opts.legacy) then
    local scope, err = V2.lookup(project)
    if err then
      return nil, err
    end
    if opts and opts.expected_binding ~= nil and not vim.deep_equal(scope or false, opts.expected_binding) then
      return nil, "Workspace binding changed. Reopen the composer before saving to the new inbox."
    end
    if scope then
      -- The v2 serializer only reads these buffers and clips the evidence.
      return V2.create(scope, input, opts and opts.key or V2.key())
    end
  end
  input = vim.deepcopy(input)
  input.project = project
  if input.source and type(input.source.git) == "table" and vim.tbl_isempty(input.source.git) then
    input.source.git = vim.empty_dict()
  end
  input.references, input.diffview = nil, nil
  input.action = "create"
  return request("rpc", input, opts)
end

function M.update(id, input, opts)
  input = vim.deepcopy(input or {})
  if input.kind == "create" or input.kind == "claim" then
    return nil, "Use create or claim to start threads or claim work"
  end
  if input.source and type(input.source.git) == "table" and vim.tbl_isempty(input.source.git) then
    input.source.git = vim.empty_dict()
  end
  input.action = input.kind == "read" and "read-state" or input.kind
  input.kind, input.thread = nil, id
  return request("rpc", input, opts)
end

function M.change(thread, input, key)
  if thread.workspace then
    return V2.change(thread.workspace, thread, vim.tbl_extend("force", input, { key = key }))
  end
  return M.update(thread.id, input)
end

function M.enqueue(id, opts)
  return request("rpc", { action = "queue", thread = id }, opts)
end

function M.claim(project, author, opts)
  return request(
    "rpc",
    { action = "claim", project = project and project ~= "" and Source.project(project) or nil, author = author },
    opts
  )
end

function M.detach(project, expected, opts)
  return request("agents.detach", { project = Source.project(project), expected = expected }, opts)
end

function M.revision(opts, done)
  return request("revision", vim.empty_dict(), opts, done)
end

return M
