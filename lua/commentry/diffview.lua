-- Diffview is a capture surface for the inbox, not a separate review store.
local M = {}
local Config = require("commentry.config")
local Git = require("commentry.inbox.git_reference")
local pending = false
local initialized = false

function M.get_current_view()
  local ok, lib = pcall(require, "diffview.lib")
  return ok and lib.get_current_view() or nil
end

-- Use the file object for the displayed side. entry.path can be the new name
-- of a rename, and scratch-buffer names are not filesystem paths.
function M.current_file_context(buf)
  local view = M.get_current_view()
  local entry = view and view.cur_entry
  if not entry or not entry.layout then
    return nil
  end
  buf = buf or vim.api.nvim_get_current_buf()
  for _, side in ipairs({ "a", "b", "c", "d" }) do
    local slot = entry.layout[side]
    local file = slot and slot.file
    if file and file.bufnr == buf and not file.nulled and not file.binary then
      local root = file.adapter and file.adapter.ctx and file.adapter.ctx.toplevel
      if not root then
        return nil
      end
      return {
        project = (vim.uv or vim.loop).fs_realpath(root) or vim.fs.normalize(root),
        file_path = file.path,
        bufnr = buf,
        side = side,
        file = file,
        view = view,
      }
    end
  end
end

function M.capture(buf, first, last)
  local context = M.current_file_context(buf)
  if not context then
    return nil, "Select a nonempty text file in Diffview"
  end
  local lines = vim.api.nvim_buf_get_lines(buf, 0, -1, false)
  if first < 1 or last < first or last > #lines then
    return nil, "Invalid capture range"
  end
  local project = context.project
  local function read(args)
    return Git.value(project, args)
  end
  local head, branch = read({ "rev-parse", "HEAD" }), read({ "branch", "--show-current" })
  local function snapshot(file, side, contents)
    if not file or file.binary then
      return nil
    end
    if not contents and not file.nulled and (not file.bufnr or not vim.api.nvim_buf_is_loaded(file.bufnr)) then
      return nil
    end
    local rev = file.rev
    local git = { head = head, branch = branch, revision = "working-tree" }
    local path = not file.nulled and file.path or nil
    if rev and rev.commit then
      git.revision = rev.commit
    elseif rev and rev.stage ~= nil then
      git.revision = ":" .. rev.stage
    end
    if path and git.revision ~= "working-tree" then
      git.blob = read({ "rev-parse", git.revision .. ":" .. path })
    end
    return {
      kind = "file",
      path = path,
      lines = contents or (path and vim.api.nvim_buf_get_lines(file.bufnr, 0, -1, false) or {}),
      filetype = path and vim.bo[file.bufnr].filetype or nil,
      modified = path and vim.bo[file.bufnr].modified or nil,
      origin = "diffview:" .. side,
      git = git,
    }
  end
  local source = snapshot(context.file, context.side, lines)
  source.first, source.last = first, last
  local capture = { project = project, source = source }
  if not require("commentry.inbox.v2").lookup(project) then
    return capture
  end
  local refs = Git.capture(project, source)
  capture.references = refs
  local layout = context.view.cur_entry.layout
  if (context.side == "a" or context.side == "b") and not (layout.c or layout.d) then
    local other_side = context.side == "a" and "b" or "a"
    local slot = layout[other_side]
    local other = snapshot(slot and slot.file, other_side)
    if other then
      local other_refs = Git.capture(project, other, refs.repository or false)
      local old, new = context.side == "a" and source or other, context.side == "b" and source or other
      local old_refs, new_refs = context.side == "a" and refs or other_refs, context.side == "b" and refs or other_refs
      refs.old_path, refs.new_path = old.path, new.path
      refs.old_revision, refs.new_revision = old.git.revision, new.git.revision
      refs.old_commit, refs.new_commit = old_refs.exact_commit, new_refs.exact_commit
      refs.old_blob, refs.new_blob = old_refs.exact_blob, new_refs.exact_blob
      capture.diffview = { old = old, new = new }
    end
  end
  return capture
end

function M.refresh()
  local context = M.current_file_context()
  -- Layout events often arrive with focus on the file panel.
  if not context then
    local view = M.get_current_view()
    local entry = view and view.cur_entry
    for _, slot in pairs(entry and entry.layout or {}) do
      if type(slot) == "table" and slot.file and slot.file.bufnr then
        context = M.current_file_context(slot.file.bufnr)
        if context then
          break
        end
      end
    end
  end
  if not context then
    return
  end
  local V2 = require("commentry.inbox.v2")
  local Locations = require("commentry.inbox.locations")
  local warn = require("commentry.util").warn
  local project = context.project
  local scope, err = V2.lookup(project)
  if err then
    warn(err)
    return
  end
  require("commentry.inbox.render").highlights()
  if not scope then
    local threads, failure = require("commentry.inbox.store").list(project)
    if threads then
      Locations.set(threads)
    else
      warn(failure)
    end
    return
  end

  local paths = {}
  for _, slot in pairs(context.view.cur_entry.layout) do
    local file = type(slot) == "table" and slot.file
    local side = file and file.bufnr and M.current_file_context(file.bufnr)
    if side and side.project == project then
      paths[side.file_path] = true
    end
  end
  for path in pairs(paths) do
    Locations.refresh_path(project, scope, path)
  end
end

local function attach()
  local view = M.get_current_view()
  local entry = view and view.cur_entry
  for _, slot in pairs(entry and entry.layout or {}) do
    if type(slot) == "table" and slot.file and slot.file.bufnr then
      local buf = slot.file.bufnr
      require("commentry.commands").attach(buf)
      require("commentry.inbox.locations").draw(buf)
    end
  end
end

function M.open(args)
  if not Config.diffview.enabled then
    return false, "Diffview is disabled"
  end
  local ok, diffview = pcall(require, "diffview")
  if not ok then
    return false, "Install diffview.nvim to use :Commentry open"
  end
  diffview.open(args or {})
  return true
end

function M.setup()
  if initialized or not Config.diffview.enabled or not Config.diffview.auto_attach then
    return
  end
  initialized = true
  vim.api.nvim_create_autocmd("User", {
    group = Config.augroup,
    pattern = { "DiffviewViewPostLayout", "DiffviewDiffBufRead", "DiffviewDiffBufWinEnter" },
    desc = "Attach inbox comments to Diffview",
    callback = function()
      attach()
      if pending then
        return
      end
      pending = true
      -- A layout emits several events. Fetch the shared inbox once per burst.
      vim.defer_fn(function()
        pending = false
        if not M.get_current_view() then
          return
        end
        attach()
        M.refresh()
      end, 100)
    end,
  })
end

function M.debug_state()
  local context = M.current_file_context()
  return { attached = context ~= nil, bufnr = vim.api.nvim_get_current_buf(), project = context and context.project }
end

return M
