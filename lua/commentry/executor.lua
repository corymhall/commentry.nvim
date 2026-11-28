local M = {}

function M.executable()
  return vim.fn.exepath("executor")
end

local function message(value)
  if type(value) == "string" then
    return value
  end
  if type(value) == "table" then
    return value.message
  end
end

local function decode(path, result)
  local ok, response = pcall(vim.json.decode, result.stdout or "")
  local stderr = vim.trim(result.stderr or "")
  local invalid = stderr ~= "" and stderr or "Invalid Executor response. Inspect the inbox before retrying a write."
  if not ok or type(response) ~= "table" then
    return nil, invalid
  end
  if response.status == "approval-required" or response.status == "input-required" then
    return nil, ("Executor %s (%s). Continue with executor resume."):format(response.status, response.requestId or "?")
  end
  local execution = type(response.execution) == "table" and response.execution or {}
  if result.code ~= 0 or response.status ~= "completed" or not execution.ok then
    return nil, message(response.error) or message(execution.error) or invalid
  end
  if not path then
    return execution.value
  end
  local outcome = type(execution.value) == "table" and execution.value or {}
  if not outcome.ok or outcome.path ~= path then
    return nil, message(outcome.error) or invalid
  end
  return outcome.value
end

-- Callback-based calls always complete on the Neovim main loop. Writes are
-- issued once so the caller can reuse its idempotency key on an explicit retry.
local function run(args, stdin, env, path, done)
  local executable = M.executable()
  local function start(callback)
    if executable == "" then
      error("Install the official Executor CLI and add executor to PATH", 0)
    end
    return vim.system(vim.list_extend({ executable }, args), {
      text = true,
      stdin = stdin,
      timeout = 35000,
      env = env,
    }, callback)
  end
  if done then
    local ok, err = pcall(
      start,
      vim.schedule_wrap(function(result)
        done(decode(path, result))
      end)
    )
    if not ok then
      vim.schedule(function()
        done(nil, tostring(err))
      end)
    end
    return
  end
  local ok, result = pcall(function()
    return start():wait()
  end)
  if not ok then
    return nil, tostring(result)
  end
  return decode(path, result)
end

function M.call(tool, input, env, done)
  local path = "tools.commentry." .. tool
  local body = vim.json.encode(next(input) and input or vim.empty_dict())
  return run({ "call", path, "--input-file", "-" }, body, env, path, done)
end

function M.execute(program, done)
  return run({ "execute", "--file", "-" }, program, nil, nil, done)
end

return M
