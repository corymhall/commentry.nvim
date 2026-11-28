-- Shared state lives in Executor. Local commands handle runtime actions.
local M = {}
local Source = require("commentry.inbox.source")

function M.directory(opts)
  return (opts and opts.directory) or vim.env.COMMENTRY_INBOX_DIR or (vim.fn.stdpath("data") .. "/commentry/inbox")
end

function M.executable()
  return vim.fn.exepath("commentry")
end

function M.executor_executable()
  return vim.fn.exepath("executor")
end

function M.command(args, opts)
  local executable = M.executable()
  if not executable or executable == "" then
    return nil, "Install the local commentry CLI and add it to PATH"
  end
  local argv = { executable, "--directory", M.directory(opts) }
  vim.list_extend(argv, args)
  local launched, result = pcall(function()
    return vim.system(argv, { text = true }):wait(40000)
  end)
  if not launched then
    return nil, "Unable to run the local Commentry CLI: " .. tostring(result)
  end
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

local function failure(value)
  if type(value) == "string" then
    return value
  end
  if type(value) == "table" then
    return value.message
  end
end

local function request(tool, input, opts)
  local executable = M.executor_executable()
  if not executable or executable == "" then
    return nil, "Install the official Executor CLI and add executor to PATH"
  end
  local path = "tools.commentry." .. tool
  local ok, result = pcall(function()
    return vim
      .system({ executable, "call", path, "--input-file", "-" }, {
        text = true,
        stdin = vim.json.encode(next(input) and input or vim.empty_dict()),
        env = { COMMENTRY_INBOX_DIR = M.directory(opts) },
      })
      :wait(35000)
  end)
  if not ok then
    return nil, tostring(result)
  end
  local decoded, response = pcall(vim.json.decode, result.stdout or "")
  local stderr = vim.trim(result.stderr or "")
  local invalid = stderr ~= "" and stderr or "Invalid Executor response. Inspect the inbox before retrying a write."
  if not decoded or type(response) ~= "table" then
    return nil, invalid
  end
  if response.status == "approval-required" or response.status == "input-required" then
    return nil, ("Executor %s (%s). Continue with executor resume."):format(response.status, response.requestId or "?")
  end
  local execution = type(response.execution) == "table" and response.execution or {}
  local outcome = type(execution.value) == "table" and execution.value or {}
  if
    result.code ~= 0
    or response.status ~= "completed"
    or not execution.ok
    or not outcome.ok
    or outcome.path ~= path
  then
    return nil, failure(response.error) or failure(execution.error) or failure(outcome.error) or invalid
  end
  return outcome.value
end

function M.list(project, opts)
  return request(
    "list",
    { project = project and project ~= "" and Source.project(project) or nil, inbox = opts and opts.inbox },
    opts
  )
end

function M.get(id, opts)
  return request("read", { thread = id }, opts)
end

function M.create(input, opts)
  input = vim.deepcopy(input or {})
  if input.source and type(input.source.git) == "table" and vim.tbl_isempty(input.source.git) then
    input.source.git = vim.empty_dict()
  end
  input.action = "create"
  input.project = Source.project(input.project ~= "" and input.project or nil)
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

function M.revision(opts)
  return request("revision", vim.empty_dict(), opts)
end

return M
