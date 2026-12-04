-- Inbox polling, cache hydration, thread detail rendering, and read state.
local Api = require("commentry.inbox.api")
local Evidence = require("commentry.inbox.evidence")
local Layout = require("commentry.inbox.layout")
local Locations = require("commentry.inbox.locations")
local Render = require("commentry.inbox.render")
local Reply = require("commentry.inbox.reply")
local Source = require("commentry.inbox.source")
local UI = require("commentry.inbox.ui")
local Util = require("commentry.util")
local M = {}

local function report(value, err)
  if not value then
    Util.error(err or "Inbox operation failed")
  end
  return value
end

local function remember_progress(view, thread)
  local sync = view.sync
  local progress = sync.scope and { cursor = sync.cursor, thread_id = thread and thread.id or sync.saved.thread_id }
  if progress and not vim.deep_equal(progress, sync.saved) then
    local ok, err = Api.save_progress(view.project, sync.scope, progress, view.scope_mode, view.tag)
    if not ok then
      Util.warn("Unable to save Commentry progress: " .. err)
    end
    sync.saved = progress
  end
end

local function ack_read(view, thread)
  local sync = view.sync
  if not thread.unread then
    return
  end
  local seen = view.reply and view.reply.id == thread.id and view.reply.last_seq
  if not seen then
    sync.opening = { id = thread.id }
    return
  end
  if seen <= (sync.seen[thread.id] or 0) then
    return
  end
  local previous_seen = sync.seen[thread.id]
  sync.seen[thread.id] = seen
  local key = ("seen-%s-%d"):format(thread.id, seen)
  Api.read_state(thread.id, { seen_seq = seen, key = key }, function(result, err)
    if view.closed then
      return
    end
    if not report(result, err) then
      if sync.seen[thread.id] == seen then
        sync.seen[thread.id] = previous_seen
      end
      return
    end
    for _, row in ipairs(view.location_threads or {}) do
      if row.id == thread.id and row.last_seq <= seen then
        row.unread = false
        view.pin_id = (view.filter == "unread" and Layout.selected(view) == row) and row.id or view.pin_id
        if vim.api.nvim_get_mode().mode == "n" then
          Render.list(view)
          M.render_detail(view)
        end
        break
      end
    end
  end)
end

function M.mark_read(view, read)
  local thread = not view.reflowing and not view.closed and Layout.selected(view) or nil
  if not thread then
    return
  end
  if read then
    ack_read(view, thread)
  else
    Api.read_state(thread.id, { unread = true, key = Api.key() }, function(result, err)
      if not view.closed and report(result, err) then
        M.refresh(view)
      end
    end)
  end
end

local function cache_history(sync, thread, messages, captures)
  local version = thread.content_seq or thread.last_seq
  local cached = sync.history[thread.id]
  if not cached or cached.version <= version then
    sync.history[thread.id] = {
      version = version,
      messages = Api.messages(messages),
      evidence = Evidence.detail(captures),
    }
  end
end

local function load_history(view, thread)
  local sync = view.sync
  if sync.detail and sync.detail.id == thread.id and sync.detail.content_seq == thread.content_seq then
    return
  end
  local token = { id = thread.id, last_seq = thread.last_seq, content_seq = thread.content_seq }
  sync.detail = token
  local prefetched = sync.prefetched
  sync.prefetched = nil
  if prefetched and type(prefetched.summary) == "table" and prefetched.summary.id == thread.id then
    if (prefetched.summary.content_seq or prefetched.summary.last_seq) == thread.content_seq then
      sync.detail = nil
      cache_history(sync, prefetched.summary, prefetched.messages, prefetched.captures)
      return M.render_detail(view)
    end
  end
  Api.thread(thread.id, thread.last_seq, function(result, err)
    if view.closed or sync.detail ~= token then
      return
    end
    sync.detail = nil
    if not result then
      if not view.reply or view.reply.id ~= thread.id then
        Render.write(
          view.thread_buf,
          { thread.title, "", "Unable to load conversation. Press R to retry." },
          "markdown"
        )
      end
      return Util.warn(err or "Unable to load conversation")
    end
    cache_history(sync, result.thread or thread, result.messages, result.captures)
    M.render_detail(view)
  end)
end

local function apply_cached(thread, cached)
  thread.messages, thread.source = cached.messages, cached.evidence.source
  thread.attachments, thread.patches = cached.evidence.attachments, cached.evidence.patches
end

function M.render_detail(view)
  if view.closed then
    return
  end
  local thread = Layout.selected(view)
  if vim.api.nvim_get_current_tabpage() == view.tab then
    Locations.select(thread and thread.id)
  end
  if not thread then
    return Layout.render_empty(view)
  end
  Render.selection(view, vim.api.nvim_win_get_cursor(view.list_win)[1])
  local sync = view.sync
  local cached = sync.history[thread.id]
  if not cached or cached.version ~= thread.content_seq then
    if view.source_thread ~= thread.id then
      Render.remember_source(view)
      Layout.apply(view, false)
      view.source_sections, view.source_thread = nil, nil
    end
    if not view.reply or view.reply.id ~= thread.id then
      Reply.remember(view)
      view.reply = nil
      Render.clear_conversation(view)
      Render.write(view.thread_buf, { thread.title, "", "Loading conversation..." }, "markdown")
      vim.bo[view.thread_buf].modified = false
    end
    UI.headers(view)
    return load_history(view, thread)
  end
  sync.detail = nil
  apply_cached(thread, cached)
  local sections = thread.source and Source.sections(thread, view.context) or {}
  local has_source = false
  for _, section in ipairs(sections) do
    if
      (section.source and section.source.kind == "file") or table.concat(section.comparison.lines, "\n"):find("%S")
    then
      has_source = true
      break
    end
  end
  Layout.apply(view, has_source)
  if has_source then
    Render.source(view, thread, sections)
  else
    view.source_sections, view.source_thread = {}, nil
  end
  Render.conversation(view, thread)
  if view.detail_thread ~= thread.id then
    vim.api.nvim_win_call(view.thread_win, function()
      vim.fn.winrestview({ topline = 1, lnum = 1, col = 0, leftcol = 0, skipcol = 0 })
    end)
    view.detail_thread = thread.id
  end
  UI.headers(view)
  remember_progress(view, thread)
  local opening = sync.opening
  if opening and opening.id == thread.id then
    sync.opening = nil
    if vim.api.nvim_get_current_tabpage() == view.tab then
      if opening.focus then
        vim.api.nvim_set_current_win(view.thread_win)
      end
      ack_read(view, thread)
    end
  end
end

local function matches_filter(view, t)
  local f = view.filter
  return (f == "unread" and (t.unread or view.pin_id == t.id))
    or (f == "read" and not t.unread)
    or (f == "open" and (not t.resolved or view.pin_id == t.id))
    or (f == "resolved" and t.resolved)
    or (f == "queued" and t.delivery ~= nil)
    or (f ~= "unread" and f ~= "read" and f ~= "open" and f ~= "resolved" and f ~= "queued")
end

function M.show_threads(view, threads, select_id)
  if view.closed or not vim.api.nvim_tabpage_is_valid(view.tab) then
    return
  end
  local old, scroll = Layout.selected(view), Layout.save_scroll(view)
  if view.filter == "open" and select_id then
    for _, thread in ipairs(threads) do
      if thread.id == select_id and thread.resolved then
        view.pin_id = select_id
      end
    end
  end
  view.location_threads, view.outdated = threads, {}
  view.threads = vim.tbl_filter(function(t)
    return matches_filter(view, t)
  end, threads)
  local row = 1
  for index, thread in ipairs(view.threads) do
    if thread.source then
      local _, outdated = Source.sections(thread, view.context)
      view.outdated[thread.id] = outdated
    end
    if thread.id == (select_id or (old and old.id)) then
      row = index
    end
  end
  Render.list(view)
  vim.api.nvim_win_set_cursor(view.list_win, { row, 0 })
  M.render_detail(view)
  if old and Layout.selected(view) and Layout.selected(view).id == old.id then
    Layout.restore_scroll(scroll)
  end
  UI.headers(view)
end

local function handle_sync(view, select_id, opts, paths_after, result, err)
  local sync = view.sync
  sync.catalog, view.loading = nil, nil
  local editing = opts.poll and view.location_threads and vim.api.nvim_get_mode().mode ~= "n"
  if not result then
    if not sync.error or not opts.poll then
      Util.warn(err or "Unable to load conversations")
    end
    sync.error = true
    if not view.location_threads then
      Render.list(view)
      M.render_detail(view)
    end
  elseif not editing and not result.unchanged then
    sync.error = nil
    view.tags = type(result.tags) == "table" and result.tags or {}
    if type(result.projects) == "table" then
      view.projects = result.projects
    end
    if type(result.worktrees) == "table" then
      view.worktrees = result.worktrees
    end
    local override = sync.scope and sync.scope.override
    local checkout = sync.scope and sync.scope.checkout
    local override_proj = override
        and type(override.project_id) == "string"
        and override.project_id ~= ""
        and override.project_id
      or nil
    sync.project_id = type(result.project) == "table" and result.project.id or override_proj or sync.project_id
    if not sync.project_id and checkout and type(checkout.repo_key) == "string" then
      for _, proj in ipairs(view.projects or {}) do
        if proj.repo_key == checkout.repo_key then
          sync.project_id = proj.id
          break
        end
      end
    end
    local override_wt = override
        and type(override.worktree_id) == "string"
        and override.worktree_id ~= ""
        and override.worktree_id
      or nil
    local result_wt = type(result.worktree) == "table"
        and type(result.worktree.id) == "string"
        and result.worktree.id ~= ""
        and result.worktree.id
      or nil
    local resolved_wt = override_wt or result_wt
    if not resolved_wt and type(result.project) ~= "table" and sync.project_id and checkout then
      for _, wt in ipairs(view.worktrees or {}) do
        if wt.project_id == sync.project_id and wt.worktree_key == checkout.worktree_key then
          resolved_wt = wt.id
          break
        end
      end
    end
    sync.worktree_id = resolved_wt or (type(result.project) ~= "table" and sync.worktree_id or nil)
    sync.prefetched = type(result.thread) == "table" and result.thread or nil
    local saved = sync.cursor == nil and sync.saved.cursor
    sync.cursor = type(saved) == "number" and math.max(0, math.min(math.floor(saved), result.cursor)) or result.cursor
    local found = false
    local threads = vim.tbl_map(function(row)
      found = found or row.id == select_id
      local row_proj = type(row.project_id) == "string" and row.project_id or nil
      local row_wt = type(row.worktree_id) == "string" and row.worktree_id or nil
      local other_project = row_proj ~= nil and row_proj ~= sync.project_id
      local other_worktree = row_wt ~= nil and row_wt ~= sync.worktree_id
      local foreign = other_project or other_worktree
      local summary = Api.summary(row, view.project, sync.scope, { foreign_worktree = foreign })
      local history = sync.history[row.id]
      if history and history.version == summary.content_seq then
        apply_cached(summary, history)
      end
      return summary
    end, result.threads or {})
    if select_id and not found then
      sync.opening = nil
      if opts.focus then
        Util.warn("Conversation was not found in this view")
      end
      select_id = nil
    end
    M.show_threads(view, threads, select_id)
    local changed = view.scope_mode == "worktree" and type(result.changed_paths) == "table" and result.changed_paths
      or nil
    if view.scope_mode == "worktree" then
      Locations.refresh_project(view.project, sync.scope, result.cursor, paths_after, changed)
      sync.paths_cursor = result.cursor
    end
    if #view.threads == 0 then
      remember_progress(view)
    end
  elseif not editing then
    sync.error, sync.cursor = nil, result.cursor or sync.cursor
    local sel = Layout.selected(view)
    if sel and not sel.messages then
      M.render_detail(view)
    end
  end
  local pending = sync.pending
  sync.pending = nil
  if pending then
    M.refresh(view, pending.id, pending.opts)
  end
end

function M.refresh(view, select_id, opts)
  opts = opts or {}
  if view.closed or not vim.api.nvim_tabpage_is_valid(view.tab) then
    return
  end
  local sync = view.sync
  if not sync.scope or sync.catalog then
    if not opts.poll and (select_id or not sync.pending) then
      sync.pending = { id = select_id, opts = opts }
    end
    return
  end
  if select_id and (opts.focus or opts.seen) then
    sync.opening = { id = select_id, focus = opts.focus }
  end
  local current = Layout.selected(view)
  local target_id = select_id
    or (current and current.id)
    or (type(sync.saved.thread_id) == "string" and sync.saved.thread_id or nil)
  sync.catalog = true
  if not view.location_threads then
    view.loading = true
    Render.list(view)
    M.render_detail(view)
  end
  sync.request_id = (sync.request_id or 0) + 1
  local req_id = sync.request_id
  local paths_after = opts.poll and view.scope_mode == "worktree" and sync.paths_cursor or nil
  Api.sync(sync.scope, {
    requested = target_id,
    known_content_seq = target_id and sync.history[target_id] and sync.history[target_id].version or nil,
    paths_after = paths_after,
    scope_mode = view.scope_mode,
    whole = view.whole,
    tag = view.tag,
    after = opts.poll and sync.cursor or nil,
  }, function(result, err)
    if view.closed then
      return
    end
    if sync.request_id ~= req_id then
      sync.catalog = nil
      local pending = sync.pending
      sync.pending = nil
      if pending then
        M.refresh(view, pending.id, pending.opts)
      end
      return
    end
    handle_sync(view, select_id, opts, paths_after, result, err)
  end)
end

return M
