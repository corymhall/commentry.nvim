local Locations = require("commentry.inbox.locations")
local Render = require("commentry.inbox.render")
local Reply = require("commentry.inbox.reply")
local Source = require("commentry.inbox.source")
local Store = require("commentry.inbox.store")
local UI = require("commentry.inbox.ui")
local Util = require("commentry.util")
local V2 = require("commentry.inbox.v2")
local M = {}
local active
local refresh
local layout
local render_detail

local function close_view(view)
  Reply.remember(view)
  view.reply = nil
  if vim.api.nvim_buf_is_valid(view.thread_buf) then
    vim.bo[view.thread_buf].modified = false
  end
  view.closed = true
  if active == view then
    if view.group then
      vim.api.nvim_del_augroup_by_id(view.group)
    end
    active = nil
  end
  if vim.api.nvim_tabpage_is_valid(view.tab) then
    -- Native window commands may close one panel or leave this as the last tab.
    -- Dispose of the whole owned view so reopening never reuses wiped buffers.
    if #vim.api.nvim_list_tabpages() == 1 then
      vim.cmd.tabnew()
    end
    vim.cmd("tabclose " .. vim.api.nvim_tabpage_get_number(view.tab))
  end
  -- The optional source buffer survives while its panel is hidden.
  if vim.api.nvim_buf_is_valid(view.source_buf) then
    vim.api.nvim_buf_delete(view.source_buf, { force = true })
  end
end

local function stamp()
  return Store.revision() or "unavailable"
end

local function report(value, err)
  if not value then
    Util.error(err or "Inbox operation failed")
  end
  return value
end

local write = Render.write

local function inspect(thread)
  local rows = {
    "Thread details",
    "",
    "ID       " .. thread.id,
    "Project  " .. thread.project,
    "Inbox    " .. (thread.inbox or "Project inbox"),
    "Created  "
      .. (thread.created_at or (thread.messages and thread.messages[1] and thread.messages[1].at) or "Unknown"),
    "Source   " .. (thread.source and (thread.source.path or thread.source.origin or "Copied text") or "Not loaded"),
  }
  if thread.source and thread.source.git then
    vim.list_extend(rows, {
      "Branch   " .. (thread.source.git.branch or "detached"),
      "HEAD     " .. (thread.source.git.head or "unborn"),
      "Revision " .. (thread.source.git.revision or "capture from editor"),
      "Blob     " .. (thread.source.git.blob or "uncommitted file"),
      "Buffer   " .. (thread.source.modified and "Unsaved changes captured" or "Saved file captured"),
    })
  end
  return rows
end

local function details(rows)
  local popup = UI.popup({ title = "Commentry", height = #rows, footer = "q / Esc close" })
  if not popup then
    return
  end
  local buf = popup.bufnr
  write(buf, rows, "text")
  Render.mark(buf, 0, "Title")
  for _, key in ipairs({ "q", "<Esc>" }) do
    popup:map("n", key, function()
      popup:unmount()
    end, { desc = "Close inbox details" })
  end
end

-- A real buffer keeps multiline editing and save/cancel behavior predictable.
local function compose(title, initial, save, dispatch)
  local popup = UI.popup({
    title = title,
    width = math.min(100, math.max(60, math.floor(vim.o.columns * 0.6))),
    height = math.max(6, math.floor(vim.o.lines * 0.35)),
    filetype = "markdown",
    footer = dispatch and "Ctrl-s save / Ctrl-d send / Esc cancel" or "Ctrl-s save / Esc cancel",
  })
  if not popup then
    return
  end
  local buf, win = popup.bufnr, popup.winid
  vim.api.nvim_buf_set_lines(buf, 0, -1, false, initial or { "" })
  local function submit(send)
    local body = table.concat(vim.api.nvim_buf_get_lines(buf, 0, -1, false), "\n")
    if not body:find("%S") then
      Util.warn("Write a comment before saving")
      return
    end
    local result = save(body)
    if result then
      vim.cmd.stopinsert()
      if vim.api.nvim_win_is_valid(win) then
        popup:unmount()
      end
      if send and dispatch then
        dispatch(result)
      end
    end
  end
  vim.keymap.set({ "n", "i" }, "<C-s>", function()
    submit(false)
  end, { buffer = buf, desc = "Save inbox message" })
  if dispatch then
    vim.keymap.set({ "n", "i" }, "<C-d>", function()
      submit(true)
    end, { buffer = buf, desc = "Save and send inbox message" })
  end
  vim.keymap.set("n", "<CR>", function()
    submit(false)
  end, { buffer = buf, desc = "Save inbox message" })
  -- Insert-mode Escape still enters normal mode, where Enter saves.
  local function cancel()
    vim.cmd.stopinsert()
    if vim.api.nvim_win_is_valid(win) then
      popup:unmount()
    end
  end
  for _, key in ipairs({ "q", "<Esc>", "<C-c>" }) do
    vim.keymap.set("n", key, cancel, { buffer = buf, desc = "Cancel inbox message" })
  end
  vim.cmd.startinsert()
  return popup
end

local function send_thread(id, mode, workspace, project)
  if workspace then
    require("commentry.inbox.agent").send_v2(project, workspace, id, mode, function()
      if active and vim.api.nvim_tabpage_is_valid(active.tab) then
        refresh(active)
      end
    end)
    return
  end
  local result, err = require("commentry.inbox.agent").send(id, mode)
  if not report(result, err) then
    return
  end
  if not result.delivery_error then
    if result.skipped then
      Util.info("Nothing new to send. Use gn to notify again about outstanding work.")
    else
      Util.info(
        mode == "queue" and (result.status == "claimed" and "Sent to the agent queue" or "Saved for delivery")
          or "Steering submitted"
      )
    end
  end
  if active and vim.api.nvim_tabpage_is_valid(active.tab) then
    refresh(active)
  end
end

local function refresh_code(project, path, thread_id)
  local scope, err = V2.lookup(project)
  if err then
    Util.warn(err)
    return
  end
  Render.highlights()
  if scope then
    if thread_id then
      Locations.invalidate_thread(project, scope, thread_id)
    end
    Locations.refresh_path(project, scope, path)
  else
    local threads, failure = Store.list(project)
    if report(threads, failure) then
      Locations.set(threads)
    end
  end
end

local function edit_pending_comment(thread, saved)
  if not thread.pending then
    Util.warn("Only pending comments can be edited. Sent conversations use replies.")
    return
  end
  if not thread.messages or not thread.messages[1] then
    Util.info("Wait for the pending comment to load")
    return
  end
  local version = thread.messages[1].id
  local previous, key
  compose("Edit pending comment", vim.split(thread.messages[1].body, "\n", { plain = true }), function(body)
    if body ~= previous then
      previous, key = body, V2.key()
    end
    local event, err = Store.change(thread, { kind = "edit-pending", body = body, expected_message = version }, key)
    if not report(event, err) then
      return false
    end
    saved(thread)
    return thread.id
  end)
end

function M.new_thread(initial, source, project)
  local view = active and vim.api.nvim_get_current_tabpage() == active.tab and active or nil
  project = project or (view and view.project) or Source.project()
  local inbox = view and view.inbox
  local legacy = view and not view.v2
  local workspace, binding_error
  if not inbox and not legacy then
    workspace, binding_error = V2.lookup(project)
    if binding_error then
      Util.error(binding_error)
      return
    end
  end
  local send
  if not inbox then
    send = function(id)
      send_thread(id, view and view.delivery_mode or "queue", workspace, project)
    end
  end
  local previous, key
  return compose(inbox and ("New thread / " .. inbox) or "New project thread", initial, function(body)
    if body ~= previous then
      previous, key = body, V2.key()
    end
    local id, err = Store.create({
      project = project,
      inbox = inbox,
      body = body,
      pending = not inbox,
      source = source or { kind = "text", lines = {}, origin = "general" },
    }, { key = key, legacy = legacy, expected_binding = workspace or false })
    if not report(id, err) then
      return false
    end
    if view then
      view.filter = "open"
      refresh(view, id)
    end
    return id
  end, send)
end

local function compose_capture(capture, title, on_saved)
  local binding, err = V2.lookup(capture.project)
  if err then
    Util.error(err)
    return
  end
  local key
  compose(title, nil, function(body)
    if body ~= capture.body then
      capture.body, key = body, V2.key()
    end
    capture.pending = true
    local id, create_err = Store.create(capture, { key = key, expected_binding = binding or false })
    if not report(id, create_err) then
      return false
    end
    Util.info("Saved inbox thread " .. id)
    if on_saved then
      on_saved(capture.project, capture.source.path)
    end
    return true
  end)
end

function M.comment(args)
  args = args or {}
  local row = vim.api.nvim_win_get_cursor(0)[1]
  local first = args.range and args.range > 0 and args.line1 or row
  local last = args.range and args.range > 0 and args.line2 or row
  local capture, err = Source.capture(vim.api.nvim_get_current_buf(), first, last)
  if not report(capture, err) then
    return
  end
  compose_capture(capture, "Comment on " .. capture.source.path .. ":" .. first .. "-" .. last, refresh_code)
end

function M.edit()
  require("commentry.inbox.locations").choose_at_cursor(function(candidate)
    if not candidate then
      return
    end
    local thread, err = Store.get_thread(candidate)
    if report(thread, err) then
      edit_pending_comment(thread, function()
        refresh_code(thread.project, candidate.source.path, thread.id)
      end)
    end
  end)
end

function M.capture_text(register)
  register = register == "" and '"' or register or '"'
  if #register ~= 1 then
    Util.error("capture-text accepts a single register name")
    return
  end
  local contents = vim.fn.getreg(register, 1, true)
  if #contents == 0 or not table.concat(contents, "\n"):find("%S") then
    Util.warn("Capture register is empty")
    return
  end
  local capture = {
    project = Source.project(),
    source = { kind = "text", lines = contents, origin = "register:" .. register },
  }
  compose_capture(capture, "Comment on captured text")
end

local function selected(view)
  if not vim.api.nvim_win_is_valid(view.list_win) then
    return nil
  end
  return view.threads[vim.api.nvim_win_get_cursor(view.list_win)[1]]
end

local function remember_workspace(view, thread)
  local sync = view.v2
  local progress = { cursor = sync.cursor, thread_id = thread and thread.id or sync.saved.thread_id }
  if not vim.deep_equal(progress, sync.saved) then
    local ok, err = V2.save_progress(view.project, sync.scope, progress)
    if not ok then
      Util.warn("Unable to save Commentry progress: " .. err)
    end
    sync.saved = progress
  end
end

local function workspace_read(view, thread)
  local sync = view.v2
  if not thread.unread then
    return
  end
  local seen = view.reply and view.reply.id == thread.id and view.reply.incoming
  if not seen then
    sync.opening = { id = thread.id }
    return
  end
  if seen <= (sync.seen[thread.id] or 0) then
    return
  end
  sync.seen[thread.id] = seen
  V2.call(sync.scope, "threads.seen", {
    thread_id = thread.id,
    cursor = seen,
    key = ("seen-%s-%d"):format(thread.id, seen),
  }, function(result, err)
    if view.closed then
      return
    end
    if not report(result, err) then
      if sync.seen[thread.id] == seen then
        sync.seen[thread.id] = nil
      end
      return
    end
    for _, row in ipairs(view.location_threads or {}) do
      if row.id == thread.id and row.incoming <= seen then
        row.unread = false
        if view.filter == "unread" and selected(view) == row then
          view.pin_id = row.id
        end
        if vim.api.nvim_get_mode().mode == "n" then
          Render.list(view)
          render_detail(view)
        end
        break
      end
    end
  end)
end

local function cache_history(sync, result)
  if result.viewer then
    sync.actor = result.viewer.actor_id
  end
  for _, member in ipairs(result.members or {}) do
    sync.members[member.id] = member
  end
  if result.messages then
    local thread = result.thread
    local version = thread.content_change or thread.last_change
    local cached = sync.history[thread.id]
    if not cached or cached.version <= version then
      sync.history[thread.id] = {
        version = version,
        messages = V2.messages(result.messages, sync.members, sync.actor),
        evidence = V2.detail(result),
      }
    end
  end
end

local function load_history(view, thread)
  local sync = view.v2
  if sync.detail and sync.detail.id == thread.id and sync.detail.content_change == thread.content then
    return
  end
  local token = { id = thread.id, last_change = thread.incoming, content_change = thread.content }
  sync.detail = token
  local prefetched = sync.prefetched
  sync.prefetched = nil
  if
    prefetched
    and (
      prefetched.thread.id ~= thread.id
      or (prefetched.thread.content_change or prefetched.thread.last_change) ~= thread.content
    )
  then
    prefetched = nil
  end
  local function current()
    return not view.closed and sync.detail == token
  end
  V2.details(sync.scope, token, sync.members, prefetched, current, function(result, err)
    if not current() then
      return
    end
    sync.detail = nil
    if not result then
      if not view.reply or view.reply.id ~= thread.id then
        write(view.thread_buf, { thread.title, "", "Unable to load conversation. Press R to retry." }, "markdown")
      end
      Util.warn(err or "Unable to load conversation")
      return
    end
    cache_history(sync, result)
    render_detail(view)
  end)
end

render_detail = function(view)
  if view.closed then
    return
  end
  local thread = selected(view)
  if view.v2 then
    if vim.api.nvim_get_current_tabpage() == view.tab then
      Locations.select(thread and thread.id)
    end
  else
    Locations.set(view.location_threads or view.threads, thread and thread.id)
  end
  if not thread then
    if view.v2 then
      view.v2.detail = nil
    end
    Render.remember_source(view)
    view.source_sections, view.source_thread = nil, nil
    Render.clear_conversation(view)
    Reply.remember(view)
    view.reply = nil
    view.detail_thread = nil
    layout(view, false)
    local rows = {
      "",
      view.loading and "  Loading conversations..." or "  No threads in this scope",
      "",
      view.inbox and "  n   Start a conversation in this inbox" or "  n   Start a project conversation",
      "  f   Choose another filter",
      "",
      "  Capture code with :Commentry comment",
      "  Capture text with :Commentry capture-text",
    }
    write(view.thread_buf, rows, "markdown")
    Render.mark(view.thread_buf, 1, "Title")
    vim.bo[view.thread_buf].modified = false
    return
  end
  Render.selection(view, vim.api.nvim_win_get_cursor(view.list_win)[1])
  local sync = view.v2
  if sync then
    local cached = sync.history[thread.id]
    if not cached or cached.version ~= thread.content then
      if view.source_thread ~= thread.id then
        Render.remember_source(view)
        layout(view, false)
        view.source_sections, view.source_thread = nil, nil
      end
      if not view.reply or view.reply.id ~= thread.id then
        Reply.remember(view)
        view.reply = nil
        Render.clear_conversation(view)
        write(view.thread_buf, { thread.title, "", "Loading conversation..." }, "markdown")
        vim.bo[view.thread_buf].modified = false
      end
      UI.headers(view, thread)
      load_history(view, thread)
      return
    end
    sync.detail = nil
    thread.messages = cached.messages
    thread.source = cached.evidence.source
    thread.attachments = cached.evidence.attachments
    thread.comparisons = cached.evidence.comparisons
  end
  local sections = thread.source and Source.sections(thread, view.context) or {}
  -- Sections include a placeholder for unanchored conversations. A file location
  -- is still useful when unavailable, but empty text alone should not open a pane.
  local has_source = false
  for _, section in ipairs(sections) do
    if
      (section.source and section.source.kind == "file") or table.concat(section.comparison.lines, "\n"):find("%S")
    then
      has_source = true
      break
    end
  end
  layout(view, has_source)
  if has_source then
    Render.source(view, thread, sections)
  else
    view.source_sections = {}
    view.source_thread = nil
  end
  Render.conversation(view, thread)
  if view.detail_thread ~= thread.id then
    -- A shorter thread must not inherit a previous conversation's scroll offset.
    vim.api.nvim_win_call(view.thread_win, function()
      vim.fn.winrestview({ topline = 1, lnum = 1, col = 0, leftcol = 0, skipcol = 0 })
    end)
    view.detail_thread = thread.id
  end
  UI.headers(view, thread)
  if sync then
    remember_workspace(view, thread)
    local opening = sync.opening
    if opening and opening.id == thread.id then
      sync.opening = nil
      if vim.api.nvim_get_current_tabpage() == view.tab then
        if opening.focus then
          vim.api.nvim_set_current_win(view.thread_win)
        end
        workspace_read(view, thread)
      end
    end
  end
end

local function show_threads(view, threads, select_id)
  if view.closed or not vim.api.nvim_tabpage_is_valid(view.tab) then
    return
  end
  local old = selected(view)
  local scroll = {}
  for _, win in ipairs({ view.source_win, view.thread_win }) do
    if vim.api.nvim_win_is_valid(win) then
      scroll[win] = vim.api.nvim_win_call(win, vim.fn.winsaveview)
    end
  end
  -- Direct navigation may deliberately visit an already resolved thread.
  -- Do not pin an open thread, so resolving it removes it from the default view.
  if view.filter == "open" and select_id then
    for _, thread in ipairs(threads) do
      if thread.id == select_id and thread.resolved then
        view.pin_id = select_id
      end
    end
  end
  view.threads, view.outdated = threads, {}
  view.location_threads = threads
  view.threads = vim.tbl_filter(function(thread)
    if view.filter == "unread" then
      return thread.unread or view.pin_id == thread.id
    end
    if view.filter == "read" then
      return not thread.unread
    end
    if view.filter == "open" then
      return not thread.resolved or view.pin_id == thread.id
    end
    if view.filter == "resolved" then
      return thread.resolved
    end
    if view.filter == "queued" then
      if thread.workspace then
        return thread.delivery ~= nil
      end
      for _, item in ipairs(thread.queue or {}) do
        if item.status == "pending" or item.status == "claimed" then
          return true
        end
      end
      return false
    end
    return true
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
  render_detail(view)
  if old and selected(view) and selected(view).id == old.id then
    for win, saved in pairs(scroll) do
      if vim.api.nvim_win_is_valid(win) then
        vim.api.nvim_win_call(win, function()
          vim.fn.winrestview(saved)
        end)
      end
    end
  end
  UI.headers(view, selected(view))
end

local function refresh_workspace(view, select_id, opts)
  local sync = view.v2
  if sync.catalog then
    if not opts.poll and (select_id or not sync.pending) then
      sync.pending = { id = select_id, opts = opts }
    end
    return
  end
  if select_id and (opts.focus or opts.seen) then
    sync.opening = { id = select_id, focus = opts.focus }
  end
  local cached = vim.empty_dict()
  for id, history in pairs(sync.history) do
    cached[id] = history.version
  end
  local thread = selected(view)
  -- A quiet change feed cannot report the passage of time. Recheck the
  -- catalog at the next normal-mode poll after a reported deadline.
  local expiry_due = sync.delivery_check and vim.uv.now() >= sync.delivery_check
  local use_feed = opts.poll and (not expiry_due or vim.api.nvim_get_mode().mode ~= "n")
  sync.catalog = true
  if not view.location_threads then
    view.loading = true
    Render.list(view)
    render_detail(view)
  end
  local started = vim.uv.now()
  local paths_after = opts.poll and sync.paths_cursor or nil
  V2.catalog(
    sync.scope,
    {
      requested = select_id,
      paths_after = paths_after,
      selected = thread and thread.id,
      default_open = view.filter == "open",
      pinned = view.pin_id,
      after = use_feed and sync.cursor or nil,
      cached = cached,
    },
    sync.members,
    function(result, err)
      if view.closed then
        return
      end
      sync.catalog, view.loading = nil, nil
      -- A background read can finish while a reply is being typed.
      local editing = opts.poll and view.location_threads and vim.api.nvim_get_mode().mode ~= "n"
      if not result then
        if not sync.error or not opts.poll then
          Util.warn(err or "Unable to load conversations")
        end
        sync.error = true
        if not view.location_threads then
          Render.list(view)
          render_detail(view)
        end
      elseif not editing and not result.unchanged then
        sync.error = nil
        if result.viewer then
          sync.actor = result.viewer.actor_id
        end
        sync.prefetched = result.history
            and {
              thread = result.thread,
              history = result.history,
              viewer = result.viewer,
              detail = result.detail,
              members = result.members,
            }
          or nil
        local saved = sync.cursor == nil and sync.saved.cursor
        sync.cursor = type(saved) == "number" and math.max(0, math.min(math.floor(saved), result.cursor))
          or result.cursor
        local found, next_delivery
        local threads = vim.tbl_map(function(row)
          local remaining = row.delivery_expires_in_ms
          if type(remaining) == "number" and remaining > 0 then
            local deadline = started + remaining
            next_delivery = next_delivery and math.min(next_delivery, deadline) or deadline
          end
          if row.id == select_id then
            found = true
          end
          local summary = V2.summary(row, view.project, sync.scope)
          local history = sync.history[row.id]
          if history and history.version == summary.content then
            summary.messages = history.messages
            summary.source = history.evidence.source
            summary.attachments = history.evidence.attachments
            summary.comparisons = history.evidence.comparisons
          end
          return summary
        end, result.threads)
        sync.delivery_check = next_delivery
        if select_id and not found then
          sync.opening = nil
          if opts.focus then
            Util.warn("Conversation was not found in this project")
          end
          select_id = nil
        end
        show_threads(view, threads, select_id)
        Locations.refresh_project(view.project, sync.scope, result.cursor, paths_after, result.changed_paths)
        sync.paths_cursor = result.cursor
        if #view.threads == 0 then
          remember_workspace(view)
        end
      elseif not editing then
        sync.error = nil
        sync.cursor = result.cursor or sync.cursor
        -- Navigation may have changed while the change-feed probe was running.
        local current = selected(view)
        if current and not current.messages then
          render_detail(view)
        end
      end
      local pending = sync.pending
      sync.pending = nil
      if pending then
        refresh(view, pending.id, pending.opts)
      end
    end
  )
end

local function poll_legacy(view)
  if view.legacy_poll then
    return
  end
  local poll = {}
  view.legacy_poll = poll
  Store.revision(nil, function(revision)
    if view.closed or view.legacy_poll ~= poll then
      return
    end
    if revision == nil or revision == view.stamp then
      view.legacy_poll = nil
      return
    end
    Store.list(view.project, { inbox = view.inbox }, function(threads, err)
      if view.closed or view.legacy_poll ~= poll then
        return
      end
      view.legacy_poll = nil
      if
        vim.api.nvim_get_current_tabpage() == view.tab
        and vim.api.nvim_get_mode().mode == "n"
        and report(threads, err)
      then
        view.stamp = revision
        show_threads(view, threads)
      end
    end)
  end)
end

refresh = function(view, select_id, opts)
  if view.closed or not vim.api.nvim_tabpage_is_valid(view.tab) then
    return
  end
  if view.v2 then
    refresh_workspace(view, select_id, opts or {})
    return
  end
  if opts and opts.poll then
    poll_legacy(view)
    return
  end
  view.legacy_poll = nil
  -- Activity during the list read must still differ from this earlier stamp.
  local revision = stamp()
  local threads, err = Store.list(view.project, { inbox = view.inbox })
  if report(threads, err) then
    view.stamp = revision
    show_threads(view, threads, select_id)
  end
end

local function scratch(name)
  local buf = vim.api.nvim_create_buf(false, true)
  vim.api.nvim_buf_set_name(buf, name)
  vim.bo[buf].bufhidden = "wipe"
  vim.bo[buf].swapfile = false
  return buf
end

local function window(buf)
  vim.api.nvim_win_set_buf(0, buf)
  vim.wo.number, vim.wo.relativenumber = false, false
  vim.wo.list = false
  vim.wo.signcolumn = "no"
  vim.wo.wrap = true
  vim.wo.linebreak = true
  vim.wo.breakindent = true
  vim.wo.cursorline = false
  vim.wo.fillchars = "eob: ,fold: "
  vim.wo.statusline = "%#CommentryInboxMuted#%=%l / %L "
  return vim.api.nvim_get_current_win()
end

layout = function(view, has_source)
  if view.closed or vim.api.nvim_get_current_tabpage() ~= view.tab then
    return
  end
  if has_source == nil then
    has_source = view.has_source or false
  end
  local wide = vim.o.columns >= 140
  local focus = vim.api.nvim_get_current_win()
  local focus_source = focus == view.source_win
  local focus_list = focus == view.list_win
  local rebuild_source = view.has_source ~= has_source or view.wide ~= wide
  local resized = view.columns ~= vim.o.columns or view.lines ~= vim.o.lines
  -- Selection and refresh should preserve native resizing and restored zoom sizes.
  if not rebuild_source and (view.zoomed or not resized) then
    return
  end
  view.reflowing = true
  if rebuild_source then
    view.zoomed = false
    Render.remember_source(view)
    if vim.api.nvim_win_is_valid(view.source_win or -1) then
      vim.api.nvim_win_close(view.source_win, true)
    end
    view.source_win = -1
  end
  if not vim.api.nvim_win_is_valid(view.thread_win or -1) then
    vim.api.nvim_set_current_win(view.list_win)
    vim.cmd("rightbelow vsplit")
    view.thread_win = window(view.thread_buf)
  end
  if has_source and not vim.api.nvim_win_is_valid(view.source_win) then
    vim.api.nvim_set_current_win(view.thread_win)
    vim.cmd(wide and "rightbelow vsplit" or "rightbelow split")
    view.source_win = window(view.source_buf)
  end
  local list_width = math.min(48, math.max(24, math.floor(vim.o.columns * 0.22)))
  vim.api.nvim_win_set_width(view.list_win, list_width)
  if has_source then
    if wide then
      vim.api.nvim_win_set_width(view.source_win, math.floor((vim.o.columns - list_width - 2) * 0.5))
    else
      vim.api.nvim_win_set_height(view.source_win, math.max(3, math.floor((vim.o.lines - 6) * 0.45)))
    end
  end
  view.wide, view.has_source = wide, has_source
  view.columns, view.lines = vim.o.columns, vim.o.lines
  UI.headers(view)
  local target = focus_source and has_source and view.source_win or focus_list and view.list_win or view.thread_win
  -- Changing the window tree is a preview update, not an explicit read action.
  vim.api.nvim_set_current_win(target)
  view.reflowing = false
end

function M.open(scope, opts)
  local origin = vim.api.nvim_get_current_win()
  Render.highlights()
  local project = Source.project(opts and opts.project)
  local inbox = opts and opts.inbox
  local binding, binding_error
  local thread_id = opts and opts.thread
  if scope == "all" or inbox then
    project = nil
  elseif not (opts and opts.legacy) then
    binding, binding_error = V2.lookup(project)
    if binding_error or (opts and opts.require_v2 and not binding) then
      Util.error(binding_error or "Bind this checkout with :Commentry inbox bind")
      return
    end
  end
  if
    active
    and (
      active.closed
      or not vim.deep_equal(active.v2 and active.v2.scope, binding)
      or (binding and active.project ~= project)
    )
  then
    close_view(active)
  end
  if active and vim.api.nvim_tabpage_is_valid(active.tab) then
    vim.api.nvim_set_current_tabpage(active.tab)
    active.project = project
    active.inbox = inbox
    active.filter = scope and scope ~= "" and scope ~= "all" and scope or "open"
    active.pin_id = nil
    layout(active)
    refresh(active, thread_id, { focus = binding ~= nil and thread_id ~= nil })
    if vim.api.nvim_win_is_valid(origin) and vim.bo[vim.api.nvim_win_get_buf(origin)].buftype == "" then
      active.origin_win = origin
    end
    return active
  end
  vim.cmd.tabnew()
  local view = {
    tab = vim.api.nvim_get_current_tabpage(),
    project = project,
    inbox = inbox,
    context = 4,
    filter = scope and scope ~= "" and scope ~= "all" and scope or "open",
    source_win = -1,
    delivery_mode = "queue",
    threads = {},
    origin_win = origin,
    outdated = {},
    list_buf = scratch("commentry://inbox"),
    source_buf = scratch("commentry://source"),
    thread_buf = scratch("commentry://thread"),
  }
  if binding then
    local saved, err = V2.progress(project, binding)
    if err then
      Util.warn(err)
    end
    view.v2 = { scope = binding, saved = saved or {}, history = {}, members = {}, seen = {} }
  end
  active = view
  vim.bo[view.source_buf].bufhidden = "hide"
  view.list_win = window(view.list_buf)
  layout(view)
  UI.headers(view)
  vim.wo[view.list_win].wrap = false
  vim.wo[view.list_win].scrolloff = 2
  vim.api.nvim_set_current_win(view.list_win)
  local function close()
    close_view(view)
  end
  local function update(input)
    local thread = selected(view)
    if thread then
      local event, err = Store.update(thread.id, input)
      if report(event, err) then
        refresh(view)
      end
    end
  end
  local function edit_pending()
    local thread = selected(view)
    if not thread or not thread.pending then
      Util.warn("Only pending comments can be edited. Sent conversations use replies.")
      return
    end
    if Reply.unsaved(view, nil, thread.id) then
      return
    end
    edit_pending_comment(thread, function()
      refresh(view, thread.id)
    end)
  end
  local function reply()
    local thread = selected(view)
    if thread then
      if thread.pending then
        edit_pending()
      elseif view.reply and view.reply.id == thread.id then
        Reply.focus(view)
      end
    end
  end
  local function discard_pending()
    local thread = selected(view)
    if not thread or not thread.pending then
      Util.warn("Only pending comments can be discarded")
      return
    end
    if Reply.unsaved(view, nil, thread.id) then
      return
    end
    if not thread.messages or not thread.messages[1] then
      Util.info("Wait for the pending comment to load")
      return
    end
    local version = thread.messages[1].id
    vim.ui.select({ "Keep", "Discard" }, { prompt = "Discard pending comment?" }, function(choice)
      if choice == "Discard" then
        local event, err = Store.change(thread, { kind = "discard-pending", expected_message = version })
        if report(event, err) and not view.closed then
          refresh(view)
        end
      end
    end)
  end
  local function toggle()
    local thread = selected(view)
    if thread and view.v2 then
      V2.call(view.v2.scope, "threads.resolve", {
        thread_id = thread.id,
        resolved = not thread.resolved,
        key = V2.key(),
      }, function(result, err)
        if not view.closed and report(result, err) then
          if not thread.resolved and thread.unread then
            workspace_read(view, thread)
          end
          refresh(view)
        end
      end)
    elseif thread then
      update({ kind = "resolve", resolved = not thread.resolved })
    end
  end
  local function mark_read(read)
    if view.reflowing or view.closed then
      return
    end
    local thread = selected(view)
    if not thread then
      return
    end
    if view.v2 then
      if read then
        workspace_read(view, thread)
      else
        V2.call(view.v2.scope, "threads.unread", { thread_id = thread.id, key = V2.key() }, function(result, err)
          if not view.closed and report(result, err) then
            refresh(view)
          end
        end)
      end
      return
    end
    if read and not thread.unread then
      return
    end
    -- A dirty inline reply still displays its saved history. Never acknowledge
    -- a newer incoming version that has not been rendered beneath that draft.
    local seen = thread.incoming
    if read and view.reply and view.reply.id == thread.id then
      seen = view.reply.incoming
      if not seen and thread.incoming then
        return
      end
    end
    local event, err = Store.update(thread.id, { kind = "read", read = read, seen = seen })
    if report(event, err) then
      thread.unread = not read or thread.incoming ~= seen
      if read and view.filter == "unread" then
        view.pin_id = thread.id
      end
      Render.list(view)
      render_detail(view)
    end
  end
  local function enter()
    vim.api.nvim_set_current_win(view.thread_win)
    mark_read(true)
  end
  local function find_thread()
    require("commentry.inbox.picker").open(view.threads, function(id)
      if not view.closed and vim.api.nvim_win_is_valid(view.list_win) then
        vim.api.nvim_set_current_win(view.list_win)
        if view.v2 then
          show_threads(view, view.location_threads or {}, id)
        else
          refresh(view, id)
        end
      end
    end)
  end
  local function zoom()
    if view.zoomed then
      vim.cmd(view.zoom_restore)
      view.zoomed = false
      layout(view)
    else
      view.zoom_restore = vim.fn.winrestcmd()
      view.zoomed = true
      vim.cmd("wincmd |")
      vim.cmd("wincmd _")
    end
    Render.list(view)
    render_detail(view)
  end
  vim.keymap.set("n", "/", find_thread, { buffer = view.list_buf, desc = "Find inbox conversation" })
  local Agent = require("commentry.inbox.agent")
  local function refresh_delivery()
    if not view.closed then
      refresh(view)
    end
  end
  local delivery_keys = { s = true, gs = true, gn = true, S = true, a = true, t = true, d = true, m = true }
  local function shared_thread()
    local thread = selected(view)
    return view.inbox or (thread and thread.inbox)
  end
  for _, buf in ipairs({ view.list_buf, view.source_buf, view.thread_buf }) do
    for key, mapping in pairs({
      ["g/"] = { find_thread, "Find inbox conversation" },
      gz = { zoom, "Maximize or restore inbox panel" },
      q = { close, "Close inbox" },
      R = {
        function()
          view.pin_id = nil
          refresh(view)
        end,
        "Refresh inbox",
      },
      r = { reply, "Reply or edit pending comment" },
      ge = { edit_pending, "Edit pending comment" },
      gd = { discard_pending, "Discard pending comment" },
      n = { M.new_thread, "New standalone thread" },
      ["<CR>"] = { enter, "Open conversation and mark read" },
      u = {
        function()
          local thread = selected(view)
          if thread then
            mark_read(thread.unread)
          end
        end,
        "Toggle read or unread",
      },
      f = {
        function()
          local filters = { "all", "unread", "read", "open", "resolved" }
          filters[#filters + 1] = "queued"
          vim.ui.select(filters, { prompt = "Inbox filter" }, function(filter)
            if filter and vim.api.nvim_tabpage_is_valid(view.tab) then
              view.pin_id = nil
              view.filter = filter
              if view.v2 then
                show_threads(view, view.location_threads or {})
              else
                refresh(view)
              end
            end
          end)
        end,
        "Filter inbox",
      },
      m = {
        function()
          vim.ui.select({ "queue", "steer" }, { prompt = "Send mode" }, function(mode)
            if mode and vim.api.nvim_tabpage_is_valid(view.tab) then
              view.delivery_mode = mode
              refresh(view)
            end
          end)
        end,
        "Choose send mode",
      },
      s = {
        function()
          local thread = selected(view)
          if thread and not Reply.unsaved(view, nil, thread.id) then
            send_thread(thread.id, view.delivery_mode, thread.workspace, thread.project)
          end
        end,
        "Queue or send selected thread",
      },
      gn = {
        function()
          local thread = selected(view)
          if not thread then
            return
          end
          if thread.workspace then
            local attempt = thread.delivery_attempt_id
            if not attempt then
              Util.info("No active claim. Use s to send or a to deliver pending work.")
              return
            end
            vim.ui.select({ "Notify again", "Hand off to selected agent", "Cancel" }, {
              prompt = "Remind the agent, or invalidate the old claim for a handoff?",
            }, function(choice)
              if choice and choice ~= "Cancel" then
                local action = choice == "Notify again" and "notify" or "handoff"
                Agent.workspace_delivery(
                  thread.project,
                  thread.workspace,
                  action,
                  thread.id,
                  nil,
                  refresh_delivery,
                  attempt
                )
              end
            end)
            return
          end
          for _, item in ipairs(thread.queue) do
            if item.status == "claimed" or item.status == "failed" then
              local choices = { "Notify again", "Hand off to selected agent", "Cancel" }
              vim.ui.select(
                choices,
                { prompt = "Remind the agent, or invalidate the old claim for a handoff?" },
                function(choice)
                  if not choice or choice == "Cancel" then
                    return
                  end
                  local args = { "agent", "--project", thread.project, "notify", thread.id, "--queue-id", item.id }
                  if choice == "Hand off to selected agent" then
                    args[#args + 1] = "--handoff"
                  end
                  local result, err = Store.command(args)
                  if report(result, err) then
                    Util.info("Notification submitted. This does not prove the agent fetched it.")
                    if vim.api.nvim_tabpage_is_valid(view.tab) then
                      refresh(view)
                    end
                  end
                end
              )
              return
            end
          end
          Util.info("No outstanding submitted request. Use s to send new comments.")
        end,
        "Notify again or explicitly hand off an outstanding request",
      },
      gs = {
        function()
          local target_project = view.project or (selected(view) and selected(view).project)
          if not target_project then
            Util.warn("Select a project thread first")
            return
          end
          if Reply.unsaved(view, target_project) then
            return
          end
          if view.v2 then
            Agent.workspace_delivery(target_project, view.v2.scope, "send-all", nil, nil, refresh_delivery)
            return
          end
          local result, err = Agent.send_all(target_project)
          if not report(result, err) then
            return
          end
          refresh(view)
          if result.failed > 0 then
            Util.warn(
              ("Sent %d thread(s), saved %d for delivery, %d need attention.\n"):format(
                result.sent,
                result.queued,
                result.failed
              ) .. table.concat(result.errors, "\n")
            )
          elseif result.queued > 0 then
            Util.warn(
              ("Sent %d thread(s). %d queued, not delivered. Press S in the inbox to attach a running project agent.\n"):format(
                result.sent,
                result.queued
              ) .. ("Skipped %d unchanged or resolved."):format(result.skipped)
            )
          elseif result.sent == 0 then
            Util.info("Nothing new to send. There are no new comments.")
          else
            Util.info(
              ("Sent %d thread(s), saved %d for delivery, skipped %d unchanged or resolved."):format(
                result.sent,
                result.queued,
                result.skipped
              )
            )
          end
        end,
        "Send all new project comments to the agent queue",
      },
      S = {
        function()
          local target_project = view.project or (selected(view) and selected(view).project)
          if not target_project then
            Util.warn("Select a project thread first")
            return
          end
          Agent.choose(target_project, view.v2 and view.v2.scope, refresh_delivery)
        end,
        "Attach an existing project agent",
      },
      a = {
        function()
          local target_project = view.project or (selected(view) and selected(view).project)
          if target_project then
            Agent.controls(target_project, view.v2 and view.v2.scope, refresh_delivery)
          end
        end,
        "Attached agent status and delivery",
      },
      t = {
        function()
          local thread = selected(view)
          if not thread then
            return
          end
          if thread.workspace then
            local attempt = thread.delivery_attempt_id
            if thread.delivery ~= "needs_attention" or not attempt then
              Util.info("No expired deliveries in this thread")
              return
            end
            vim.ui.select({ "Keep expired", "Retry request" }, {
              prompt = "Inspect partial work before retrying the same request",
            }, function(choice)
              if choice == "Retry request" then
                Agent.workspace_delivery(
                  thread.project,
                  thread.workspace,
                  "retry",
                  thread.id,
                  nil,
                  refresh_delivery,
                  attempt
                )
              end
            end)
            return
          end
          for _, item in ipairs(thread.queue) do
            if item.status == "failed" then
              vim.ui.select(
                { "Keep failed", "Retry request" },
                { prompt = item.error or "Inspect partial work before retrying" },
                function(choice)
                  if choice == "Retry request" then
                    update({ kind = "retry", queue_id = item.id })
                  end
                end
              )
              return
            end
          end
          Util.info("No failed requests in this thread")
        end,
        "Retry a failed or expired request after inspecting partial work",
      },
      d = {
        function()
          local thread = selected(view)
          if not thread then
            return
          end
          if thread.workspace then
            Agent.cancel_v2(thread, refresh_delivery)
            return
          end
          for _, item in ipairs(thread.queue) do
            if item.status == "pending" then
              update({ kind = "cancel", queue_id = item.id, pending_only = true })
              return
            end
          end
          Util.info("No pending request to remove; claimed work must finish or be explicitly cancelled through the CLI")
        end,
        "Remove the oldest pending request from the queue",
      },
      x = { toggle, "Resolve or reopen thread" },
      gl = {
        function()
          local thread = selected(view)
          if not thread or view.source_thread ~= thread.id then
            return
          end
          if not vim.api.nvim_win_is_valid(view.source_win) then
            Util.info("This conversation has no source sections")
            return
          end
          vim.ui.select(view.source_sections, {
            prompt = "Source sections",
            format_item = function(item)
              return item.title
            end,
          }, function(item)
            if
              item
              and selected(view) == thread
              and view.source_thread == thread.id
              and vim.api.nvim_win_is_valid(view.source_win)
            then
              for _, current in ipairs(view.source_sections or {}) do
                if current.id == item.id then
                  vim.api.nvim_set_current_win(view.source_win)
                  vim.api.nvim_win_set_cursor(view.source_win, { current.first, 0 })
                  vim.cmd("normal! zv")
                  break
                end
              end
            end
          end)
        end,
        "Jump to a source section",
      },
      gf = {
        function()
          local thread = selected(view)
          if not thread or view.source_thread ~= thread.id then
            return
          end
          local row = vim.api.nvim_win_is_valid(view.source_win) and vim.api.nvim_win_get_cursor(view.source_win)[1]
            or 1
          local section = Render.source_section(view, row)
          -- Outside the source pane, default to the first code section rather
          -- than assigning a file to an unrelated saved comparison.
          if vim.api.nvim_get_current_win() ~= view.source_win and (not section or not section.source) then
            for _, item in ipairs(view.source_sections or {}) do
              if item.source and item.source.kind == "file" then
                section = item
                break
              end
            end
          end
          if not section or not section.source or section.source.kind ~= "file" then
            Util.warn("This section has no code location. Use gl to choose a code section.")
            return
          end
          local ok, err = Locations.jump(vim.tbl_extend("force", thread, { source = section.source }), view.origin_win)
          if ok then
            view.origin_win = vim.api.nvim_get_current_win()
          else
            Util.warn(err)
          end
        end,
        "Go to code for the source section",
      },
      e = {
        function()
          view.context = view.context == 4 and 16 or 4
          render_detail(view)
        end,
        "Expand or collapse source context",
      },
      i = {
        function()
          local thread = selected(view)
          if thread then
            details(inspect(thread))
          end
        end,
        "Inspect thread and Git provenance",
      },
      gy = {
        function()
          local thread = selected(view)
          if not thread then
            return
          end
          if vim.fn.has("clipboard") == 0 then
            Util.warn("A clipboard provider is required to copy a thread")
            return
          end
          local text = table.concat({
            "Read this Commentry inbox thread and use it as context for my request.",
            "Project: " .. (view.v2 and view.v2.scope.project_id or thread.project),
            view.v2 and ("Workspace: " .. view.v2.scope.workspace) or ("Inbox: " .. (thread.inbox or "Project inbox")),
            "Thread: " .. thread.id,
            "Keep replies in the same thread.",
          }, "\n")
          local ok, err = pcall(vim.fn.setreg, "+", text)
          if not ok or err ~= 0 then
            Util.error("Could not copy thread: " .. tostring(err))
            return
          end
          Util.info("Thread reference copied to clipboard")
        end,
        "Copy thread reference for another agent",
      },
      ["?"] = {
        function()
          local shared = shared_thread()
          local keys = {
            "Inbox keys",
            "",
            "j / k   Select a thread in the list",
            shared and "r       Focus the inline reply" or "r       Edit pending comment or focus the inline reply",
            "visual mc Quote selected thread text into the reply",
            "visual mn Start a new thread from selected thread text",
            shared and ":write  Save the reply" or ":write  Save the reply, then s sends it",
            "n       New standalone thread",
            "Enter   Open and mark read",
            "f       Filter threads",
            "gy      Copy thread reference for another agent",
            "Ctrl-h/j/k/l  Move between panels",
            "Tab / Shift-Tab  Cycle panels",
            "/ in list, g/ anywhere  Find a conversation",
            "gz      Maximize or restore the current panel",
            "x       Resolve or reopen",
            "za      Fold or unfold a message",
            "zR      Expand all messages",
            "i       Inspect thread details",
            "R       Refresh",
            "q       Close inbox",
          }
          vim.list_extend(keys, {
            "",
            "u       Toggle read/unread",
            "visual r  Quote a source selection into the reply",
            "gl      Jump to a source section",
            "gf      Go to code, gC returns to its thread",
            "e       Expand or collapse code context",
          })
          if not shared then
            vim.list_extend(keys, {
              "",
              "Project review and delivery",
              "ge      Edit a pending comment before sending",
              "gd      Discard a pending comment",
              "m       Choose queue or steer mode",
              "s       Queue or send the selected thread",
              "gs      Send all new project comments to the agent queue",
              "gn      Notify again or explicitly hand off outstanding work",
              "S       Attach an existing project agent",
              "a       Attached agent status and delivery",
              "t       Retry a failed or expired request",
              "d       Remove the oldest pending queue request",
              "Ctrl-d  Save and send from the composer",
            })
          end
          details(keys)
        end,
        "Show inbox help",
      },
    }) do
      -- The conversation is an editor now. Leave insert, append, undo, change,
      -- delete and other ordinary text keys available in its normal mode.
      local text_key = vim.tbl_contains({ "r", "ge", "gd", "s", "gs", "q", "?", "gf", "gl", "g/", "gz", "gy" }, key)
      if buf ~= view.thread_buf or text_key then
        local callback = mapping[1]
        if delivery_keys[key] then
          callback = function()
            if shared_thread() then
              Util.warn("Named inboxes do not support agent delivery")
              return
            end
            mapping[1]()
          end
        end
        vim.keymap.set("n", key, callback, { buffer = buf, desc = mapping[2] })
      end
    end
    for key, step in pairs({ ["<Tab>"] = 1, ["<S-Tab>"] = -1 }) do
      vim.keymap.set("n", key, function()
        local wins = { view.list_win, view.thread_win }
        if vim.api.nvim_win_is_valid(view.source_win) then
          wins[#wins + 1] = view.source_win
        end
        local index = vim.fn.index(wins, vim.api.nvim_get_current_win())
        vim.api.nvim_set_current_win(wins[(index + step) % #wins + 1])
      end, { buffer = buf, desc = "Cycle inbox panels" })
    end
    for key, direction in pairs({ h = "h", j = "j", k = "k", l = "l" }) do
      vim.keymap.set("n", "<C-" .. key .. ">", function()
        vim.cmd("wincmd " .. direction)
      end, { buffer = buf, desc = "Move to the " .. direction .. " panel" })
    end
  end
  for _, key in ipairs({ "za", "zA", "zo", "zO", "zc", "zC", "zr", "zm", "zR", "zM" }) do
    local command = key
    vim.keymap.set("n", key, function()
      local count = vim.v.count > 0 and tostring(vim.v.count) or ""
      vim.cmd("normal! " .. count .. command)
      Render.decorate_conversation(view)
    end, { buffer = view.thread_buf, desc = "Update message headers after " .. key })
  end
  local group = vim.api.nvim_create_augroup("CommentryInbox", { clear = true })
  view.group = group
  vim.bo[view.thread_buf].buftype = "acwrite"
  vim.api.nvim_create_autocmd("BufWriteCmd", {
    group = group,
    buffer = view.thread_buf,
    desc = "Save the inline inbox reply without changing conversation history",
    callback = function()
      local id = view.reply and view.reply.id
      if Reply.save(view) then
        refresh(view, id)
      end
    end,
  })
  vim.api.nvim_create_autocmd("BufWipeout", {
    group = group,
    buffer = view.thread_buf,
    desc = "Retain an inline draft when its conversation buffer closes",
    callback = function()
      Reply.remember(view)
    end,
  })
  vim.keymap.set("x", "r", function()
    local thread = selected(view)
    if thread and thread.pending then
      Util.warn("Send the pending comment before quoting into a reply. Use ge to edit it.")
      return
    end
    local first, last = vim.fn.getpos("v"), vim.fn.getpos(".")
    local lines = vim.fn.getregion(first, last, {
      type = vim.fn.mode(),
      exclusive = vim.o.selection == "exclusive",
    })
    local low, high = math.min(first[2], last[2]), math.max(first[2], last[2])
    local labels = {}
    for _, section in ipairs(view.source_sections or {}) do
      if low <= section.last and high >= section.first then
        local source = section.source
        labels[#labels + 1] = source
            and source.path
            and ((section.id == "original" and "Original context / " or "") .. source.path)
          or section.title
      end
    end
    if #labels > 0 then
      table.insert(lines, 1, table.concat(labels, "; "))
    end
    vim.cmd.normal({ args = { "\27" }, bang = true })
    if selected(view) then
      Reply.focus(view, lines)
    end
  end, { buffer = view.source_buf, desc = "Quote source selection in an inline reply" })
  local function thread_selection()
    local first, last = vim.fn.getpos("v"), vim.fn.getpos(".")
    local lines = vim.fn.getregion(first, last, {
      type = vim.fn.mode(),
      exclusive = vim.o.selection == "exclusive",
    })
    vim.cmd.normal({ args = { "\27" }, bang = true })
    return lines
  end
  vim.keymap.set("x", "mc", function()
    local thread = selected(view)
    if not thread or thread.pending then
      Util.warn("Send the pending comment before quoting into a reply. Use ge to edit it.")
      return
    end
    if view.reply and view.reply.id == thread.id then
      Reply.focus(view, thread_selection())
    end
  end, { buffer = view.thread_buf, desc = "Quote selected conversation text in the reply" })
  vim.keymap.set("x", "mn", function()
    local thread = selected(view)
    if not thread then
      return
    end
    local lines = thread_selection()
    local initial = {}
    for _, line in ipairs(lines) do
      initial[#initial + 1] = "> " .. line
    end
    vim.list_extend(initial, { "", "" })
    local popup = M.new_thread(initial, {
      kind = "text",
      lines = lines,
      origin = "thread:" .. thread.id,
    }, thread.project)
    if popup and vim.api.nvim_win_is_valid(popup.winid) then
      vim.api.nvim_win_set_cursor(popup.winid, { #initial, 0 })
    end
  end, { buffer = view.thread_buf, desc = "Start a new thread from selected conversation text" })
  vim.api.nvim_create_autocmd("WinClosed", {
    group = group,
    desc = "Dispose of the inbox when a native command closes an owned panel",
    callback = function(args)
      local win = tonumber(args.match)
      if view.reflowing or view.closed then
        return
      end
      if win == view.list_win or win == view.source_win or win == view.thread_win then
        view.closed = true
        -- WinClosed runs while Neovim is changing the window tree.
        vim.schedule(function()
          close_view(view)
        end)
      end
    end,
  })
  vim.api.nvim_create_autocmd("CursorMoved", {
    group = group,
    buffer = view.list_buf,
    desc = "Update the selected inbox conversation and diff",
    callback = function()
      render_detail(view)
    end,
  })
  vim.api.nvim_create_autocmd("FocusGained", {
    group = group,
    desc = "Refresh external inbox replies when Neovim regains focus",
    callback = function()
      if vim.api.nvim_get_current_tabpage() == view.tab then
        refresh(view, nil, { poll = true })
      end
    end,
  })
  vim.api.nvim_create_autocmd("WinEnter", {
    group = group,
    buffer = view.thread_buf,
    desc = "Mark the displayed conversation read when opening its panel",
    callback = function()
      if view.reflowing then
        return
      end
      mark_read(true)
    end,
  })
  vim.api.nvim_create_autocmd("ColorScheme", {
    group = group,
    desc = "Restore theme-linked inbox highlights",
    callback = Render.highlights,
  })
  vim.api.nvim_create_autocmd("TabEnter", {
    group = group,
    desc = "Adapt the inbox when returning after an editor resize",
    callback = function()
      if vim.api.nvim_get_current_tabpage() == view.tab then
        layout(view, view.source_thread ~= nil)
        if view.v2 then
          local thread = selected(view)
          Locations.select(thread and thread.id)
        end
        refresh(view, nil, { poll = true })
      end
    end,
  })
  vim.api.nvim_create_autocmd("VimResized", {
    group = group,
    desc = "Fit inbox list labels to the window width",
    callback = function()
      if vim.api.nvim_tabpage_is_valid(view.tab) and vim.api.nvim_win_is_valid(view.list_win) then
        if vim.api.nvim_get_current_tabpage() ~= view.tab then
          return
        end
        layout(view)
        Render.list(view)
        render_detail(view)
      end
    end,
  })
  local restored = view.v2 and view.v2.saved.thread_id
  refresh(view, thread_id or (type(restored) == "string" and restored or nil), {
    focus = view.v2 ~= nil and thread_id ~= nil,
    seen = view.v2 ~= nil and thread_id ~= nil,
  })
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
      refresh(view, nil, { poll = true })
    end
    vim.defer_fn(poll, view.v2 and (view.v2.error and 10000 or 2500) or 1500)
  end
  vim.defer_fn(poll, view.v2 and 2500 or 1500)
  return view
end

return M
