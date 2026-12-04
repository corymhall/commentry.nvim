-- Public inbox entrypoints, view lifecycle, and view autocmds.
local Actions = require("commentry.inbox.actions")
local Api = require("commentry.inbox.api")
local Keymaps = require("commentry.inbox.keymaps")
local Layout = require("commentry.inbox.layout")
local Locations = require("commentry.inbox.locations")
local Render = require("commentry.inbox.render")
local Reply = require("commentry.inbox.reply")
local Source = require("commentry.inbox.source")
local Sync = require("commentry.inbox.sync")
local UI = require("commentry.inbox.ui")
local Util = require("commentry.util")
local M = {}
local active

local function close_view(view)
  Layout.close(view, function(closed)
    if active == closed then
      active = nil
    end
  end)
end

local function attach_autocmds(view)
  local group = vim.api.nvim_create_augroup("CommentryInbox", { clear = true })
  view.group = group
  vim.bo[view.thread_buf].buftype = "acwrite"
  local function on(event, opts)
    opts.group = group
    vim.api.nvim_create_autocmd(event, opts)
  end
  on("BufWriteCmd", {
    buffer = view.thread_buf,
    desc = "Save the inline inbox reply without changing conversation history",
    callback = function()
      Reply.save(view, function(saved, id)
        if saved and not view.closed then
          Sync.refresh(view, id)
        end
      end)
    end,
  })
  on("BufWipeout", {
    buffer = view.thread_buf,
    desc = "Retain an inline draft when its conversation buffer closes",
    callback = function()
      Reply.remember(view)
    end,
  })
  on("WinClosed", {
    desc = "Dispose of the inbox when a native command closes an owned panel",
    callback = function(args)
      local win = tonumber(args.match)
      if
        not view.reflowing
        and not view.closed
        and (win == view.list_win or win == view.source_win or win == view.thread_win)
      then
        view.closed = true
        vim.schedule(function()
          close_view(view)
        end)
      end
    end,
  })
  on("CursorMoved", {
    buffer = view.list_buf,
    desc = "Update the selected inbox conversation and diff",
    callback = function()
      Sync.render_detail(view)
    end,
  })
  on("FocusGained", {
    desc = "Refresh external inbox replies when Neovim regains focus",
    callback = function()
      if vim.api.nvim_get_current_tabpage() == view.tab then
        Sync.refresh(view, nil, { poll = true })
      end
    end,
  })
  on("WinEnter", {
    buffer = view.thread_buf,
    desc = "Mark the displayed conversation read when opening its panel",
    callback = function()
      if not view.reflowing then
        Sync.mark_read(view, true)
      end
    end,
  })
  on("ColorScheme", { desc = "Restore theme-linked inbox highlights", callback = Render.highlights })
  on("TabEnter", {
    desc = "Adapt the inbox when returning after an editor resize",
    callback = function()
      if vim.api.nvim_get_current_tabpage() == view.tab then
        Layout.apply(view, view.source_thread ~= nil)
        local thread = Layout.selected(view)
        Locations.select(thread and thread.id)
        Sync.refresh(view, nil, { poll = true })
      end
    end,
  })
  on("VimResized", {
    desc = "Fit inbox list labels to the window width",
    callback = function()
      if
        vim.api.nvim_tabpage_is_valid(view.tab)
        and vim.api.nvim_win_is_valid(view.list_win)
        and vim.api.nvim_get_current_tabpage() == view.tab
      then
        Layout.apply(view)
        Render.list(view)
        Sync.render_detail(view)
      end
    end,
  })
end

local function start_poll(view)
  local function poll()
    if view.closed or not vim.api.nvim_tabpage_is_valid(view.tab) then
      return
    end
    local win = vim.api.nvim_get_current_win()
    if
      vim.api.nvim_get_current_tabpage() == view.tab
      and vim.api.nvim_get_mode().mode == "n"
      and (win == view.list_win or win == view.source_win or win == view.thread_win)
    then
      Sync.refresh(view, nil, { poll = true })
    end
    vim.defer_fn(poll, view.sync.error and 10000 or 2500)
  end
  vim.defer_fn(poll, 2500)
end

local function hydrate_scope(view, scope, thread_id)
  if view.closed then
    return
  end
  local saved, progress_err = Api.progress(view.project, scope, view.scope_mode, view.tag)
  if progress_err then
    Util.warn(progress_err)
  end
  view.sync.scope, view.sync.saved = scope, saved or {}
  local pending = view.sync.pending
  view.sync.pending = nil
  local restored = view.sync.saved.thread_id
  local target = (pending and pending.id) or thread_id or (type(restored) == "string" and restored or nil)
  Sync.refresh(view, target, (pending and pending.opts) or { focus = thread_id ~= nil, seen = thread_id ~= nil })
  start_poll(view)
end

function M.open(filter, opts)
  local origin = vim.api.nvim_get_current_win()
  Render.highlights()
  local project = Source.project(opts and opts.project)
  local thread_id = opts and opts.thread
  local scope_mode = opts and opts.scope_mode or ((opts and opts.whole) and "project" or "worktree")
  local whole = scope_mode == "project"
  local tag = opts and opts.tag
  local cached = Api.cached_scope(project)
  if
    active
    and (
      active.closed
      or active.project ~= project
      or (cached and active.sync.scope and not vim.deep_equal(active.sync.scope, cached))
    )
  then
    close_view(active)
  end
  if active and vim.api.nvim_tabpage_is_valid(active.tab) then
    vim.api.nvim_set_current_tabpage(active.tab)
    active.project, active.pin_id = project, nil
    active.filter = filter and filter ~= "" and filter or "open"
    local target_id = thread_id
    if active.scope_mode ~= scope_mode or active.tag ~= tag then
      active.scope_mode = scope_mode
      active.whole = whole
      active.tag = tag
      active.location_threads = nil
      active.sync.request_id = (active.sync.request_id or 0) + 1
      active.sync.cursor = nil
      active.sync.paths_cursor = nil
      active.sync.saved = active.sync.scope and (Api.progress(project, active.sync.scope, scope_mode, tag) or {}) or {}
      if not target_id and type(active.sync.saved.thread_id) == "string" then
        target_id = active.sync.saved.thread_id
      end
    end
    Layout.apply(active)
    Sync.refresh(active, target_id, { focus = thread_id ~= nil, seen = thread_id ~= nil })
    if vim.api.nvim_win_is_valid(origin) and vim.bo[vim.api.nvim_win_get_buf(origin)].buftype == "" then
      active.origin_win = origin
    end
    return active
  end
  vim.cmd.tabnew()
  local view = {
    tab = vim.api.nvim_get_current_tabpage(),
    project = project,
    scope_mode = scope_mode,
    whole = whole,
    tag = tag,
    tags = {},
    projects = {},
    worktrees = {},
    context = 4,
    filter = filter and filter ~= "" and filter or "open",
    source_win = -1,
    delivery_mode = "queue",
    threads = {},
    loading = true,
    origin_win = origin,
    outdated = {},
    list_buf = Layout.scratch("commentry://inbox"),
    source_buf = Layout.scratch("commentry://source"),
    thread_buf = Layout.scratch("commentry://thread"),
    sync = { saved = {}, history = {}, seen = {} },
  }
  active = view
  vim.bo[view.source_buf].bufhidden = "hide"
  view.list_win = Layout.window(view.list_buf)
  Layout.apply(view)
  UI.headers(view)
  vim.wo[view.list_win].wrap, vim.wo[view.list_win].scrolloff = false, 2
  vim.api.nvim_set_current_win(view.list_win)
  Render.list(view)
  Sync.render_detail(view)
  Keymaps.attach(view, function()
    close_view(view)
  end)
  attach_autocmds(view)
  Api.resolve_scope(project, function(scope, err)
    if view.closed then
      return
    end
    if not scope then
      view.loading = nil
      Render.list(view)
      Sync.render_detail(view)
      Util.error(err or "Unable to resolve Commentry checkout scope")
      return
    end
    hydrate_scope(view, scope, thread_id)
  end, { refresh = true })
  return view
end

function M.new_thread(initial, source, project, target)
  return Actions.new_thread(active, initial, source, project, target)
end

M.comment = Actions.comment
M.edit = Actions.edit
M.capture_text = Actions.capture_text

return M
