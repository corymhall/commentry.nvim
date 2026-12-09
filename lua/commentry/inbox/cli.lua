-- Pure-local CLI wrapper, state directory, and progress persistence.
local Executor = require("commentry.executor")
local M = {}

local function default_state_dir()
  local xdg = vim.env.XDG_STATE_HOME
  if type(xdg) == "string" and xdg ~= "" then
    return vim.fs.joinpath(xdg, "commentry")
  end
  local home = (vim.uv or vim.loop).os_homedir() or vim.fn.expand("~")
  return vim.fs.joinpath(home, ".local", "state", "commentry")
end

function M.directory(opts)
  if opts and opts.directory and opts.directory ~= "" then
    return opts.directory
  end
  local env_dir = vim.env.COMMENTRY_INBOX_DIR
  if type(env_dir) == "string" and env_dir ~= "" then
    return env_dir
  end
  return default_state_dir()
end

function M.executable()
  return vim.fn.exepath("commentry")
end

---@param value any
---@return string|nil, string|nil
function M.normalize_origin(value)
  if type(value) ~= "string" then
    return nil, "expected http(s)://host[:port] origin"
  end
  local trimmed = vim.trim(value)
  if trimmed == "" or trimmed:find("[%s@?#]") then
    return nil, "expected http(s)://host[:port] origin"
  end
  local scheme, authority = trimmed:match("^([Hh][Tt][Tt][Pp][Ss]?)://([^/]+)/?$")
  if not scheme or not authority then
    return nil, "expected http(s)://host[:port] origin"
  end
  local valid_authority = false
  if authority:sub(1, 1) == "[" then
    local addr, port = authority:match("^%[([%x:]+)%]:(%d+)$")
    local port_num = tonumber(port)
    valid_authority = authority:match("^%[[%x:]+%]$") ~= nil
      or (addr ~= nil and addr ~= "" and port_num ~= nil and port_num >= 1 and port_num <= 65535)
  elseif not authority:find(":", 1, true) then
    valid_authority = authority ~= ""
  else
    local host, port = authority:match("^([^:]+):(%d+)$")
    local port_num = tonumber(port)
    valid_authority = host ~= nil and host ~= "" and port_num ~= nil and port_num >= 1 and port_num <= 65535
  end
  if not valid_authority then
    return nil, "expected http(s)://host[:port] origin"
  end
  return scheme:lower() .. "://" .. authority, nil
end

---@return { host: string|nil, source: string, err: string|nil }
function M.executor_host()
  local env_host = vim.trim(vim.env.COMMENTRY_EXECUTOR_HOST or "")
  if env_host ~= "" then
    local normalized, err = M.normalize_origin(env_host)
    if not normalized then
      return { host = nil, source = "env:COMMENTRY_EXECUTOR_HOST", err = "Invalid COMMENTRY_EXECUTOR_HOST: " .. err }
    end
    return { host = normalized, source = "env:COMMENTRY_EXECUTOR_HOST" }
  end

  local config = package.loaded["commentry.config"]
  local cfg_host = type(config) == "table" and type(config.executor) == "table" and config.executor.host or nil
  if type(cfg_host) == "string" and vim.trim(cfg_host) ~= "" then
    local normalized, err = M.normalize_origin(cfg_host)
    if not normalized then
      return { host = nil, source = "config", err = "Invalid config executor.host: " .. err }
    end
    return { host = normalized, source = "config" }
  end

  local host_path = vim.fs.joinpath(M.directory(), "host.json")
  if vim.uv.fs_stat(host_path) then
    local read_ok, lines = pcall(vim.fn.readfile, host_path)
    if not read_ok then
      return { host = nil, source = "file", err = "Unable to read Commentry host file " .. host_path }
    end
    local decode_ok, data = pcall(vim.json.decode, table.concat(lines, "\n"))
    if not decode_ok or type(data) ~= "table" then
      return { host = nil, source = "file", err = "Invalid Commentry host file " .. host_path }
    end
    local normalized, err = M.normalize_origin(data.host)
    if not normalized then
      return { host = nil, source = "file", err = "Invalid Commentry host file " .. host_path .. ": " .. err }
    end
    return { host = normalized, source = "file" }
  end

  local global_host = vim.trim(vim.env.EXECUTOR_HOST or "")
  if global_host ~= "" then
    return { host = global_host, source = "env:EXECUTOR_HOST" }
  end
  return { host = nil, source = "executor_default" }
end

M.executor_executable = Executor.executable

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

function M.run(args, opts, done)
  done = done or function() end
  local executable = M.executable()
  if not executable or executable == "" then
    vim.schedule(function()
      done(nil, "Install the local commentry CLI and add it to PATH")
    end)
    return
  end
  local argv = { executable }
  if opts and type(opts.directory) == "string" and opts.directory ~= "" then
    vim.list_extend(argv, { "--directory", opts.directory })
  end
  vim.list_extend(argv, args)
  local ok, err = pcall(
    vim.system,
    argv,
    {
      text = true,
      stdin = opts and opts.stdin or nil,
      timeout = opts and opts.timeout or 40000,
    },
    vim.schedule_wrap(function(result)
      done(decode(result))
    end)
  )
  if not ok then
    vim.schedule(function()
      done(nil, tostring(err))
    end)
  end
end

function M.scope(project, done)
  local args = { "scope" }
  if project and project ~= "" then
    vim.list_extend(args, { "--project", project })
  end
  M.run(args, nil, done)
end

function M.bind(project, override, done)
  local args = { "scope", "bind", "--project", project, "--project-id", override.project_id }
  if override.worktree_id and override.worktree_id ~= "" then
    vim.list_extend(args, { "--worktree-id", override.worktree_id })
  end
  if override.name and override.name ~= "" then
    vim.list_extend(args, { "--name", override.name })
  end
  M.run(args, nil, done)
end

function M.unbind(project, done)
  M.run({ "scope", "unbind", "--project", project }, nil, done)
end

function M.agent(subcommand, project, extra_args, opts, done)
  local args = { "agent", "--project", project, subcommand }
  if extra_args then
    vim.list_extend(args, extra_args)
  end
  M.run(args, opts, done)
end

function M.overrides_fingerprint()
  local path = vim.fs.joinpath(M.directory(), "overrides.json")
  if not vim.uv.fs_stat(path) then
    return ""
  end
  local ok, lines = pcall(vim.fn.readfile, path)
  return ok and table.concat(lines, "\n") or ""
end

local function progress_path(checkout, scope, scope_or_whole, tag)
  local dir = (scope and scope.directory) or M.directory()
  local ov = scope and scope.override
  local ck = scope and scope.checkout
  local mode = type(scope_or_whole) == "string" and scope_or_whole or (scope_or_whole and "project" or "worktree")
  local bucket
  if mode == "global" then
    bucket = "global"
  elseif mode == "all" then
    bucket = "all"
  elseif mode == "unassigned" then
    bucket = "unassigned"
  elseif mode == "project" then
    bucket = "whole-project"
  else
    bucket = (ov and ov.worktree_id) or (ck and ck.worktree_key) or ""
  end
  local scope_checkout = (mode == "global" or mode == "all") and "" or checkout
  local scope_project = (mode == "global" or mode == "all") and ""
    or (ov and ov.project_id or (ck and ck.repo_key) or "")
  local key = {
    scope_checkout,
    scope_project,
    bucket,
  }
  if type(tag) == "string" and tag ~= "" then
    key[4] = tag
  end
  return vim.fs.joinpath(dir, "progress", vim.fn.sha256(vim.json.encode(key)) .. ".json")
end

function M.progress(checkout, scope, scope_or_whole, tag)
  local path = progress_path(checkout, scope, scope_or_whole, tag)
  local stat, err, code = vim.uv.fs_stat(path)
  if not stat then
    return nil, code ~= "ENOENT" and err or nil
  end
  local ok, data = pcall(function()
    return vim.json.decode(table.concat(vim.fn.readfile(path), "\n"))
  end)
  if not ok or type(data) ~= "table" then
    return nil, "Invalid Commentry state file " .. path
  end
  return data
end

function M.save_progress(checkout, scope, progress, scope_or_whole, tag)
  local path = progress_path(checkout, scope, scope_or_whole, tag)
  local ok, err = pcall(vim.fn.mkdir, vim.fs.dirname(path), "p", 448)
  if not ok then
    return nil, tostring(err)
  end
  local temporary = path .. ".tmp-" .. vim.uv.os_getpid()
  local saved, code = pcall(vim.fn.writefile, { vim.json.encode(progress) }, temporary, "b")
  if saved and code == 0 then
    local renamed, rename_err = vim.uv.fs_rename(temporary, path)
    if renamed then
      return true
    end
    err = rename_err
  else
    err = saved and "Unable to write " .. temporary or code
  end
  vim.uv.fs_unlink(temporary)
  return nil, tostring(err)
end

return M
