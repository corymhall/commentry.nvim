local Source = require("commentry.inbox.source")
local Util = require("commentry.util")
local V2 = require("commentry.inbox.v2")
local M = {}
local ns = vim.api.nvim_create_namespace("commentry.inbox.locations")
local legacy_threads, current = {}, nil
local projects = {}
local initialized = false
local visited = {}

local function locations(thread)
  local items = Source.locations(thread)
  local source = visited[thread.id]
  if source then
    for _, item in ipairs(items) do
      if vim.deep_equal(item.source, source) then
        return items
      end
    end
    items[#items + 1] = { source = source }
  end
  return items
end

local function file_context(buf)
  local diff = require("commentry.diffview").current_file_context(buf)
  if diff then
    return vim.fs.joinpath(diff.project, diff.file_path), diff.project
  end
  if vim.bo[buf].buftype == "" then
    return vim.api.nvim_buf_get_name(buf)
  end
end

local function known_project(path)
  -- Bound worktrees are registered by the inbox, capture, or Diffview. Ordinary
  -- buffers can find that cache without running Git as the user navigates.
  for parent in vim.fs.parents(path) do
    if projects[parent] then
      return parent
    end
  end
end

local function display(buf)
  local path, project = file_context(buf)
  if not path or path == "" then
    return path, nil, {}
  end
  project = project or known_project(path)
  local cache = projects[project]
  local rows = legacy_threads
  if cache and vim.deep_equal(V2.lookup(project), cache.scope) then
    local entry = cache.paths[path]
    rows = entry and entry.items or {}
  end
  local contents = #rows > 0 and vim.api.nvim_buf_get_lines(buf, 0, -1, false) or nil
  return path, contents, rows
end

local function matches_path(thread, source, path)
  return source.kind == "file" and vim.fs.joinpath(thread.project, source.path) == path
end

function M.draw(buf)
  if not vim.api.nvim_buf_is_loaded(buf) then
    return
  end
  vim.api.nvim_buf_clear_namespace(buf, ns, 0, -1)
  local path, contents, items = display(buf)
  if not contents then
    return
  end
  local cards, seen = {}, {}
  for _, thread in ipairs(items) do
    if not thread.resolved or thread.id == current then
      for _, attachment in ipairs(locations(thread)) do
        local source = attachment.source
        if matches_path(thread, source, path) then
          local target = Source.locate(vim.tbl_extend("force", thread, { source = source }), contents)
          if target then
            local key = thread.id .. ":" .. target.first .. ":" .. target.last
            if not seen[key] then
              cards[#cards + 1] = { thread = thread, first = target.first, last = target.last }
              seen[key] = true
            end
          end
        end
      end
    end
  end
  require("commentry.inbox.cards").draw(buf, ns, cards)
  if #cards > 0 then
    vim.api.nvim_buf_call(buf, function()
      if vim.fn.maparg("gC", "n") == "" then
        vim.keymap.set("n", "gC", M.open_at_cursor, { buffer = buf, desc = "Open inbox thread at cursor" })
      end
    end)
  end
end

function M.choose_at_cursor(callback)
  local path, contents, items = display(vim.api.nvim_get_current_buf())
  local row = vim.api.nvim_win_get_cursor(0)[1]
  local candidates, seen = {}, {}
  for _, thread in ipairs(items) do
    for _, attachment in ipairs(locations(thread)) do
      if matches_path(thread, attachment.source, path) then
        local target = Source.locate(vim.tbl_extend("force", thread, { source = attachment.source }), contents)
        if target and row >= target.first and row <= target.last and not seen[thread.id] then
          candidates[#candidates + 1], seen[thread.id] = thread, true
        end
      end
    end
  end
  if #candidates == 1 then
    callback(candidates[1])
  elseif #candidates > 1 then
    vim.ui.select(candidates, {
      prompt = "Code conversations",
      format_item = function(t)
        return t.title
      end,
    }, callback)
  else
    Util.info("No inbox thread at this line")
  end
end

function M.open_at_cursor()
  M.choose_at_cursor(function(thread)
    if thread then
      require("commentry.inbox").open(nil, {
        project = thread.project,
        thread = thread.id,
        legacy = not thread.workspace,
      })
    end
  end)
end

local function bind(project, scope)
  local cache = projects[project]
  if not cache or not vim.deep_equal(cache.scope, scope) then
    cache = { scope = scope, paths = {} }
    projects[project] = cache
  end
  return cache
end

local function read_path(project, cache, path, force)
  local previous = cache.paths[path]
  if not force and previous and previous.cursor == cache.cursor then
    return
  end
  -- Replacing the entry also invalidates older callbacks for this path. Keep
  -- the previous rows visible while the new read is in flight.
  local entry = { cursor = cache.cursor, items = previous and previous.items }
  cache.paths[path] = entry
  local root = project:gsub("/$", "")
  local relative = path:sub(#root + 2)
  V2.locations(cache.scope, project, relative, function(items, err)
    if projects[project] ~= cache or cache.paths[path] ~= entry or entry.cursor ~= cache.cursor then
      return
    end
    if not items or not vim.deep_equal(V2.lookup(project), cache.scope) then
      entry.cursor = false -- Let the next navigation retry an unsuccessful read.
      if err then
        Util.warn(err)
      end
      return
    end
    entry.items = items
    for _, buf in ipairs(vim.api.nvim_list_bufs()) do
      if vim.api.nvim_buf_is_loaded(buf) and file_context(buf) == path then
        M.draw(buf)
      end
    end
  end)
end

local function setup()
  if initialized then
    return
  end
  initialized = true
  local group = vim.api.nvim_create_augroup("CommentryInboxLocations", { clear = true })
  vim.api.nvim_create_autocmd("BufEnter", {
    group = group,
    desc = "Load code comments for a file in a known bound checkout",
    callback = function(event)
      local path, diff_project = file_context(event.buf)
      local project = path and path ~= "" and not diff_project and known_project(path)
      local scope = project and V2.lookup(project)
      if scope then
        read_path(project, bind(project, scope), path)
      end
      M.draw(event.buf)
    end,
  })
  vim.api.nvim_create_autocmd({ "TextChanged", "TextChangedI" }, {
    group = group,
    desc = "Redraw code comments from cached captures",
    callback = function(event)
      M.draw(event.buf)
    end,
  })
  vim.keymap.set("n", "<Plug>(CommentryThread)", M.open_at_cursor, { desc = "Open inbox thread at cursor" })
end

function M.refresh_path(project, scope, path)
  setup()
  read_path(project, bind(project, scope), vim.fs.joinpath(project, path), true)
end

function M.invalidate_thread(project, scope, id)
  local cache = bind(project, scope)
  for _, entry in pairs(cache.paths) do
    for _, thread in ipairs(entry.items or {}) do
      if thread.id == id then
        entry.cursor = false
        break
      end
    end
  end
end

function M.refresh_project(project, scope, cursor, since, changed_paths)
  if not vim.deep_equal(V2.lookup(project), scope) then
    return
  end
  setup()
  local cache = bind(project, scope)
  if cache.cursor == cursor then
    return
  end
  local previous = cache.cursor
  cache.cursor = cursor
  if since == previous and changed_paths then
    local changed = {}
    for _, relative in ipairs(changed_paths) do
      changed[vim.fs.joinpath(project, relative)] = true
    end
    for path, entry in pairs(cache.paths) do
      if entry.cursor == previous and not changed[path] then
        entry.cursor = cursor
      end
    end
  end
  for _, win in ipairs(vim.api.nvim_list_wins()) do
    local path, owner = file_context(vim.api.nvim_win_get_buf(win))
    if path and path ~= "" and (owner or known_project(path)) == project then
      read_path(project, cache, path)
    end
  end
end

local function redraw()
  for _, buf in ipairs(vim.api.nvim_list_bufs()) do
    M.draw(buf)
  end
end

function M.select(id)
  if current ~= id then
    current = id
    redraw()
  end
end

function M.set(items, selected)
  setup()
  legacy_threads, current = items, selected
  redraw()
end

function M.jump(thread, win)
  local target, err = Source.locate(thread)
  if not target then
    return nil, err
  end
  if win and vim.api.nvim_win_is_valid(win) then
    vim.api.nvim_set_current_win(win)
  else
    vim.cmd.tabnew()
  end
  local buf = vim.fn.bufadd(target.path)
  vim.fn.bufload(buf)
  vim.api.nvim_win_set_buf(0, buf)
  vim.api.nvim_win_set_cursor(0, { target.first, 0 })
  -- A live section can show code newer than its saved attachment. Retain this
  -- visited snapshot for markers and gC without mutating the stored capture.
  visited[thread.id] = thread.source
  vim.cmd("normal! zz")
  -- Only claim a free buffer-local shortcut. The Plug action is always available.
  if vim.fn.maparg("gC", "n") == "" then
    vim.keymap.set("n", "gC", M.open_at_cursor, { buffer = buf, desc = "Open inbox thread at cursor" })
  end
  M.draw(buf)
  require("commentry.inbox.animate").flash(buf, target.first, target.last)
  return true
end

return M
