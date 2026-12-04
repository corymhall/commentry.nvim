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
