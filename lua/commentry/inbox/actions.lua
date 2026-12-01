-- User actions for creating, editing, resolving, inspecting, and sending threads.
local Agent = require("commentry.inbox.agent")
local Api = require("commentry.inbox.api")
local Layout = require("commentry.inbox.layout")
local Locations = require("commentry.inbox.locations")
local Render = require("commentry.inbox.render")
local Reply = require("commentry.inbox.reply")
local Source = require("commentry.inbox.source")
local Sync = require("commentry.inbox.sync")
local Util = require("commentry.util")
local M = {}

local function report(value, err)
  if not value then
    Util.error(err or "Inbox operation failed")
  end
  return value
end

local function refresh_code(project, path, thread_id)
  Api.resolve_scope(project, function(scope, err)
    if err then
      Util.warn(err)
      return
    end
    if not scope then
      return
    end
    Render.highlights()
    if thread_id then
      Locations.invalidate_thread(project, scope, thread_id)
    end
    Locations.refresh_path(project, scope, path)
  end)
end

function M.inspect(thread)
  local rows = {
    "Thread details",
    "",
    "ID       " .. thread.id,
    "Project  " .. (thread.project_id or thread.project or "Unknown"),
    "Checkout " .. (thread.project or "Different worktree"),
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
  Layout.details(rows)
end

function M.edit_draft(thread, saved)
  if not thread.draft then
    Util.warn("Only draft comments can be edited. Sent conversations use replies.")
    return
  end
  if not thread.messages or not thread.messages[1] then
    Util.info("Wait for the draft comment to load")
    return
  end
  local previous, key
  Layout.compose(
    "Edit draft comment",
    vim.split(thread.messages[1].body, "\n", { plain = true }),
    function(body, finish)
      if body ~= previous then
        previous, key = body, Api.key()
      end
      Api.edit_draft(thread.id, body, key, function(event, err)
        if not report(event, err) then
          finish(false)
          return
        end
        if saved then
          saved(thread)
        end
        finish(thread.id)
      end)
    end
  )
end

local function create_with_guard(project, input_builder, fingerprint, key_state, finish)
  local changed_err = "Project binding changed. Reopen the composer before saving to the new inbox."
  if Api.overrides_fingerprint() ~= fingerprint then
    Util.error(changed_err)
    return finish(false)
  end
  Api.resolve_scope(project, function(scope, err)
    if not report(scope, err) then
      return finish(false)
    end
    if Api.overrides_fingerprint() ~= fingerprint then
      Util.error(changed_err)
      return finish(false)
    end
    Api.create(scope, input_builder(), key_state.key, function(id, create_err)
      if not report(id, create_err) then
        return finish(false)
      end
      finish({ id = id, scope = scope })
    end)
  end, { refresh = true })
end

function M.new_thread(active_view, initial, source, project)
  local view = active_view
      and not active_view.closed
      and vim.api.nvim_get_current_tabpage() == active_view.tab
      and active_view
    or nil
  project = project or (view and view.project) or Source.project()
  local fingerprint, key_state = Api.overrides_fingerprint(), {}
  local function dispatch(created)
    Agent.send(project, created.scope, created.id, view and view.delivery_mode or "queue", function()
      if view and not view.closed then
        Sync.refresh(view, created.id)
      end
    end)
  end
  return Layout.compose("New project thread", initial, function(body, finish)
    if body ~= key_state.body then
      key_state.body, key_state.key = body, Api.key()
    end
    local function build()
      return {
        project = project,
        body = body,
        draft = true,
        source = source or { kind = "text", lines = {}, origin = "general" },
      }
    end
    create_with_guard(project, build, fingerprint, key_state, function(created)
      if created and view and not view.closed then
        view.filter = "open"
        Sync.refresh(view, created.id)
      end
      finish(created)
    end)
  end, dispatch)
end

local function compose_capture(capture, title, on_saved)
  local fingerprint, key_state = Api.overrides_fingerprint(), {}
  Layout.compose(title, nil, function(body, finish)
    if body ~= key_state.body then
      key_state.body, key_state.key = body, Api.key()
    end
    local function build()
      return vim.tbl_extend("force", capture, { body = body, draft = true })
    end
    create_with_guard(capture.project, build, fingerprint, key_state, function(created)
      if not created then
        return finish(false)
      end
      Util.info("Saved inbox thread " .. created.id)
      if on_saved then
        on_saved(capture.project, capture.source.path)
      end
      finish(created)
    end)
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
  Locations.choose_at_cursor(function(candidate)
    if not candidate then
      return
    end
    Api.thread(candidate.id, nil, function(result, err)
      if not report(result, err) then
        return
      end
      local thread = Api.summary(result.thread, candidate.project, candidate.scope)
      thread.messages = Api.messages(result.messages)
      M.edit_draft(thread, function()
        refresh_code(thread.project, candidate.source.path, thread.id)
      end)
    end)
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

function M.discard_draft(view)
  local thread = Layout.selected(view)
  if not thread or not thread.draft then
    Util.warn("Only draft comments can be discarded")
    return
  end
  if Reply.unsaved(view, nil, thread.id) then
    return
  end
  vim.ui.select({ "Keep", "Discard" }, { prompt = "Discard draft comment?" }, function(choice)
    if choice ~= "Discard" then
      return
    end
    Api.discard_draft(thread.id, Api.key(), function(event, err)
      if report(event, err) and not view.closed then
        Sync.refresh(view)
      end
    end)
  end)
end

function M.toggle_resolve(view)
  local thread = Layout.selected(view)
  if not thread then
    return
  end
  Api.resolve(thread.id, not thread.resolved, Api.key(), function(result, err)
    if not view.closed and report(result, err) then
      Sync.refresh(view)
    end
  end)
end

function M.copy_ref(view)
  local thread = Layout.selected(view)
  if not thread then
    return
  end
  if vim.fn.has("clipboard") == 0 then
    Util.warn("A clipboard provider is required to copy a thread")
    return
  end
  local text = table.concat({
    "Read this Commentry inbox thread and use it as context for my request.",
    "Project: " .. (thread.project_id or view.sync.project_id or view.project),
    "Thread: " .. thread.id,
    "Keep replies in the same thread.",
  }, "\n")
  local ok, err = pcall(vim.fn.setreg, "+", text)
  if not ok or err ~= 0 then
    Util.error("Could not copy thread: " .. tostring(err))
    return
  end
  Util.info("Thread reference copied to clipboard")
end

function M.select_section(view)
  local thread = Layout.selected(view)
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
      and Layout.selected(view) == thread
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
end

function M.jump_source(view)
  local thread = Layout.selected(view)
  if not thread or view.source_thread ~= thread.id then
    return
  end
  local row = vim.api.nvim_win_is_valid(view.source_win) and vim.api.nvim_win_get_cursor(view.source_win)[1] or 1
  local section = Render.source_section(view, row)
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
  if thread.foreign_worktree or not thread.project then
    Util.warn("Open the thread's worktree to jump to its code")
    return
  end
  local ok, err = Locations.jump(vim.tbl_extend("force", thread, { source = section.source }), view.origin_win)
  if ok then
    view.origin_win = vim.api.nvim_get_current_win()
  else
    Util.warn(err)
  end
end

return M
