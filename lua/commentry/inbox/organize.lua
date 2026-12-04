-- Scope/tag parsing, view switchers, tag editing, and thread move actions.
local Api = require("commentry.inbox.api")
local Layout = require("commentry.inbox.layout")
local Sync = require("commentry.inbox.sync")
local Util = require("commentry.util")
local M = {}

local SCOPE_TOKENS = {
  worktree = true,
  project = true,
  unassigned = true,
  global = true,
  all = true,
}

local FILTER_TOKENS = {
  unread = true,
  read = true,
  open = true,
  resolved = true,
  queued = true,
}

local CAPTURE_SCOPES = {
  worktree = true,
  unassigned = true,
  global = true,
}

local SCOPE_LABELS = {
  worktree = "worktree",
  unassigned = "unassigned",
  project = "project",
  global = "global",
  all = "all",
}

local function normalize_tag(raw)
  local tag = tostring(raw or ""):gsub("^%s*#?", ""):gsub("%s+$", ""):lower()
  if tag == "" or #tag > 32 or not tag:match("^[a-z0-9][a-z0-9_-]*$") then
    return nil, "Invalid tag '" .. tostring(raw) .. "'. Use lowercase letters, numbers, '-' or '_'."
  end
  return tag
end

function M.parse_tag_input(text)
  local seen, tags = {}, {}
  for token in tostring(text or ""):gmatch("[^%s,]+") do
    local tag, err = normalize_tag(token)
    if not tag then
      return nil, err
    end
    if not seen[tag] then
      seen[tag] = true
      tags[#tags + 1] = tag
    end
  end
  if #tags > 16 then
    return nil, "A thread can have at most 16 tags"
  end
  table.sort(tags)
  return tags
end

function M.parse_inbox_args(raw)
  local scope_mode, filter, tag
  for _, token in ipairs(vim.split(raw or "", "%s+", { trimempty = true })) do
    if token:sub(1, 1) == "#" then
      if tag then
        return nil, "Specify at most one #tag filter"
      end
      local parsed, err = normalize_tag(token)
      if not parsed then
        return nil, err
      end
      tag = parsed
    elseif SCOPE_TOKENS[token] then
      if scope_mode then
        return nil, "Specify at most one scope (worktree, project, unassigned, global, all)"
      end
      scope_mode = token
    elseif FILTER_TOKENS[token] then
      if filter then
        return nil, "Specify at most one status filter (unread, read, open, resolved, queued)"
      end
      filter = token
    else
      return nil,
        "Use :Commentry inbox [worktree|project|unassigned|global|all] [unread|read|open|resolved|queued] [#tag]"
    end
  end
  if not scope_mode then
    scope_mode = tag and "all" or "worktree"
  end
  return { scope_mode = scope_mode, filter = filter, tag = tag }
end

function M.parse_capture_args(raw)
  local scope_mode, seen, tags = nil, {}, {}
  for _, token in ipairs(vim.split(raw or "", "%s+", { trimempty = true })) do
    if token:sub(1, 1) == "#" then
      local parsed, err = normalize_tag(token)
      if not parsed then
        return nil, err
      end
      if not seen[parsed] then
        seen[parsed] = true
        tags[#tags + 1] = parsed
      end
    elseif CAPTURE_SCOPES[token] then
      if scope_mode then
        return nil, "Specify at most one scope (worktree, unassigned, global)"
      end
      scope_mode = token
    else
      return nil, "Invalid destination argument '" .. token .. "'. Use [worktree|unassigned|global] [#tag...]"
    end
  end
  if #tags > 16 then
    return nil, "A thread can have at most 16 tags"
  end
  table.sort(tags)
  return { scope_mode = scope_mode, tags = tags }
end

function M.scope_title(scope_mode)
  return SCOPE_LABELS[scope_mode] or "worktree"
end

local function apply_view_query(view, scope_mode, tag)
  if view.closed or not vim.api.nvim_tabpage_is_valid(view.tab) then
    return
  end
  view.scope_mode = scope_mode
  view.whole = scope_mode == "project"
  view.tag = tag
  view.pin_id = nil
  view.location_threads = nil
  view.sync.request_id = (view.sync.request_id or 0) + 1
  view.sync.cursor = nil
  view.sync.paths_cursor = nil
  view.sync.saved = view.sync.scope and (Api.progress(view.project, view.sync.scope, scope_mode, tag) or {}) or {}
  local restored = type(view.sync.saved.thread_id) == "string" and view.sync.saved.thread_id or nil
  Sync.refresh(view, restored)
end

function M.switch_scope(view)
  local choices = {
    { mode = "worktree", label = "Worktree (current)" },
    { mode = "unassigned", label = "Project (unassigned / backlog)" },
    { mode = "project", label = "Project (all worktrees)" },
    { mode = "global", label = "Global (no project)" },
    { mode = "all", label = "All projects and global" },
  }
  vim.ui.select(choices, {
    prompt = "Inbox scope",
    format_item = function(item)
      local mark = item.mode == (view.scope_mode or "worktree") and "* " or "  "
      return mark .. item.label
    end,
  }, function(choice)
    if choice then
      apply_view_query(view, choice.mode, view.tag)
    end
  end)
end

function M.filter_tag(view)
  local choices = {
    { kind = "clear", label = "All tags (clear filter)" },
  }
  for _, tag in ipairs(view.tags or {}) do
    local mark = tag == view.tag and "* " or "  "
    choices[#choices + 1] = { kind = "tag", tag = tag, label = mark .. "#" .. tag }
  end
  choices[#choices + 1] = { kind = "custom", label = "Enter tag..." }
  vim.ui.select(choices, {
    prompt = "Filter by tag",
    format_item = function(item)
      return item.label
    end,
  }, function(choice)
    if not choice or view.closed or not vim.api.nvim_tabpage_is_valid(view.tab) then
      return
    end
    if choice.kind == "clear" then
      apply_view_query(view, view.scope_mode, nil)
    elseif choice.kind == "tag" then
      apply_view_query(view, view.scope_mode, choice.tag)
    elseif choice.kind == "custom" then
      vim.ui.input({ prompt = "Tag filter (#slug, empty clears): ", default = view.tag or "" }, function(value)
        if value == nil then
          return
        end
        if vim.trim(value) == "" then
          apply_view_query(view, view.scope_mode, nil)
          return
        end
        local tag, err = normalize_tag(value)
        if not tag then
          Util.error(err)
          return
        end
        apply_view_query(view, view.scope_mode, tag)
      end)
    end
  end)
end

function M.edit_tags(view)
  local thread = Layout.selected(view)
  if not thread then
    return
  end
  vim.ui.input({
    prompt = "Thread tags (comma-separated, empty clears): ",
    default = table.concat(thread.tags or {}, ", "),
  }, function(text)
    if text == nil or view.closed or not vim.api.nvim_tabpage_is_valid(view.tab) then
      return
    end
    local tags, err = M.parse_tag_input(text)
    if not tags then
      Util.error(err)
      return
    end
    Api.organize(thread.id, { tags = tags }, Api.key(), function(result, req_err)
      if not result then
        Util.error(req_err or "Unable to update tags")
        return
      end
      if not view.closed then
        Sync.refresh(view, thread.id)
      end
    end)
  end)
end

local function perform_move(view, thread, patch)
  Api.organize(thread.id, patch, Api.key(), function(result, err)
    if not result then
      Util.error(err or "Unable to move thread")
      return
    end
    if view.project then
      require("commentry.inbox.locations").invalidate_project(view.project)
    end
    if not view.closed then
      view.sync.cursor = nil
      Sync.refresh(view)
    end
  end)
end

local function choose_remote_target(view, thread)
  Api.call("inbox.sync", { scope = "all", limit = 1 }, function(result, err)
    if not result then
      Util.error(err or "Unable to list projects and worktrees")
      return
    end
    if view.closed or not vim.api.nvim_tabpage_is_valid(view.tab) then
      return
    end
    local projects = type(result.projects) == "table" and result.projects or {}
    if #projects == 0 then
      Util.info("No projects exist yet")
      return
    end
    local worktrees = type(result.worktrees) == "table" and result.worktrees or {}
    vim.ui.select(projects, {
      prompt = "Target project",
      format_item = function(item)
        return item.name
      end,
    }, function(project)
      if not project or view.closed or not vim.api.nvim_tabpage_is_valid(view.tab) then
        return
      end
      local targets = {
        { label = "Project (unassigned)", patch = { project_id = project.id } },
      }
      for _, wt in ipairs(worktrees) do
        if wt.project_id == project.id then
          targets[#targets + 1] = {
            label = "Worktree: " .. wt.name,
            patch = { project_id = project.id, worktree_id = wt.id },
          }
        end
      end
      vim.ui.select(targets, {
        prompt = "Destination in " .. project.name,
        format_item = function(item)
          return item.label
        end,
      }, function(dest)
        if dest then
          perform_move(view, thread, dest.patch)
        end
      end)
    end)
  end)
end

function M.move_thread(view)
  local thread = Layout.selected(view)
  if not thread then
    return
  end
  local scope = view.sync and view.sync.scope
  local ov = scope and scope.override
  local ck = scope and scope.checkout
  local options = {}

  if ov and type(ov.project_id) == "string" and ov.project_id ~= "" then
    if type(ov.worktree_id) == "string" and ov.worktree_id ~= "" then
      options[#options + 1] = {
        label = "Current worktree",
        patch = { project_id = ov.project_id, worktree_id = ov.worktree_id },
      }
    end
    options[#options + 1] = {
      label = "Project (unassigned)",
      patch = { project_id = ov.project_id },
    }
  elseif ck then
    options[#options + 1] = {
      label = "Current worktree",
      patch = { checkout = ck },
    }
    options[#options + 1] = {
      label = "Project (unassigned)",
      patch = { checkout = ck, project_only = true },
    }
  end

  options[#options + 1] = { label = "Global (no project)", patch = { global = true } }
  options[#options + 1] = { label = "Other project / worktree...", remote = true }

  vim.ui.select(options, {
    prompt = "Move thread to",
    format_item = function(item)
      return item.label
    end,
  }, function(choice)
    if not choice or view.closed or not vim.api.nvim_tabpage_is_valid(view.tab) then
      return
    end
    if choice.remote then
      choose_remote_target(view, thread)
    else
      perform_move(view, thread, choice.patch)
    end
  end)
end

return M
