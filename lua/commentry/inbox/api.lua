-- Async client for the 17 unversioned Commentry Executor tools and scope cache.
local CLI = require("commentry.inbox.cli")
local Evidence = require("commentry.inbox.evidence")
local Executor = require("commentry.executor")
local M = {}

local scopes = {}

local function one_line(value)
  return (tostring(value or ""):gsub("[\r\n]", " "))
end

local function format_time(ms)
  return type(ms) == "number" and os.date("!%Y-%m-%dT%H:%M:%SZ", math.floor(ms / 1000)) or nil
end

function M.call(tool, input, done)
  return Executor.call(tool, input or {}, done)
end

function M.scope_filter(scope, mode)
  local scope_mode = type(mode) == "string" and mode or (mode and "project" or "worktree")
  if scope_mode == "global" then
    return { scope = "global" }
  end
  if scope_mode == "all" then
    return { scope = "all" }
  end
  local ov = scope and scope.override
  if ov and type(ov.project_id) == "string" and ov.project_id ~= "" then
    if scope_mode == "unassigned" then
      return { scope = "project", project_id = ov.project_id, unassigned_only = true }
    end
    if scope_mode == "project" or not ov.worktree_id or ov.worktree_id == "" then
      return { scope = "project", project_id = ov.project_id }
    end
    return { scope = "worktree", project_id = ov.project_id, worktree_id = ov.worktree_id }
  end
  local ck = scope and scope.checkout
  if not ck then
    return { scope = "all", unassigned_only = scope_mode == "unassigned" and true or nil }
  end
  if scope_mode == "unassigned" then
    return { scope = "project", repo_key = ck.repo_key, unassigned_only = true }
  end
  return scope_mode == "project" and { scope = "project", repo_key = ck.repo_key }
    or { scope = "worktree", repo_key = ck.repo_key, worktree_key = ck.worktree_key }
end

function M.cached_scope(project)
  local entry = scopes[project]
  if
    entry
    and (entry.scope.directory or entry.directory) == CLI.directory()
    and entry.fingerprint == CLI.overrides_fingerprint()
  then
    return entry.scope
  end
end

function M.clear_scope(project)
  if project then
    scopes[project] = nil
  else
    scopes = {}
  end
end

local function cache_scope(project, scope, directory, fingerprint)
  if scope then
    local entry = {
      scope = scope,
      directory = directory or scope.directory or CLI.directory(),
      fingerprint = fingerprint ~= nil and fingerprint or CLI.overrides_fingerprint(),
    }
    scopes[project] = entry
    if scope.project and scope.project ~= project then
      scopes[scope.project] = entry
    end
  end
end

function M.resolve_scope(project, done, opts)
  local cached = not (opts and opts.refresh) and M.cached_scope(project)
  if cached then
    vim.schedule(function()
      done(cached)
    end)
    return
  end
  local directory, fingerprint = CLI.directory(), CLI.overrides_fingerprint()
  CLI.scope(project, function(scope, err)
    cache_scope(project, scope, directory, fingerprint)
    done(scope, err)
  end)
end

function M.bind(project, override, done)
  local filter = { scope = "project", project_id = override.project_id, limit = 1 }
  if override.worktree_id and override.worktree_id ~= "" then
    filter.scope, filter.worktree_id = "worktree", override.worktree_id
  end
  M.call("inbox.sync", filter, function(result, err)
    if not result then
      return done(nil, err)
    end
    local name = override.name or (type(result.project) == "table" and result.project.name or nil)
    CLI.bind(
      project,
      { project_id = override.project_id, worktree_id = override.worktree_id, name = name },
      function(scope, bind_err)
        cache_scope(project, scope)
        if scope then
          require("commentry.inbox.locations").invalidate_project(scope.project or project)
        end
        done(scope, bind_err)
      end
    )
  end)
end

function M.unbind(project, done)
  CLI.unbind(project, function(scope, err)
    cache_scope(project, scope)
    if scope then
      require("commentry.inbox.locations").invalidate_project(scope.project or project)
    end
    done(scope, err)
  end)
end

function M.choose_project(project, on_bound, on_error)
  M.call("inbox.sync", { scope = "all", limit = 1 }, function(result, err)
    if not result then
      return on_error(err or "Unable to list Commentry projects")
    end
    local projects = result.projects or {}
    if #projects == 0 then
      return on_error("No Commentry projects exist yet. Save a thread first to provision a project automatically.")
    end
    local function choose(item)
      if item then
        M.bind(project, { project_id = item.id, name = item.name }, function(scope, bind_err)
          if scope then
            on_bound(scope)
          else
            on_error(bind_err)
          end
        end)
      end
    end
    if #projects == 1 then
      choose(projects[1])
    else
      vim.ui.select(projects, {
        prompt = "Commentry project",
        format_item = function(item)
          return item.name
        end,
      }, choose)
    end
  end)
end

local function sync_filter(scope, mode, tag)
  local input = M.scope_filter(scope, mode)
  local ov = scope and scope.override
  local has_override_worktree = ov and type(ov.worktree_id) == "string" and ov.worktree_id ~= ""
  if input.scope == "project" and not has_override_worktree then
    local ck = scope and scope.checkout
    if ck and type(ck.worktree_key) == "string" and ck.worktree_key ~= "" then
      input.worktree_key = ck.worktree_key
    end
  end
  if type(tag) == "string" and tag ~= "" then
    input.tag = tag
  end
  return input
end

function M.sync(scope, req, done)
  local mode = req.scope_mode or req.whole
  local input = sync_filter(scope, mode, req.tag)
  input.after, input.paths_after, input.limit = req.after, req.paths_after, 100
  input.thread_id, input.known_content_seq, input.include_resolved = req.requested, req.known_content_seq, true
  M.call("inbox.sync", input, function(first, err)
    if not first or first.unchanged or type(first.next) ~= "string" then
      return done(first, err)
    end
    local threads = vim.deepcopy(first.threads or {})
    local function more(after_id)
      local page_in = sync_filter(scope, mode, req.tag)
      page_in.limit, page_in.after_id, page_in.include_resolved = 100, after_id, true
      M.call("inbox.sync", page_in, function(page, page_err)
        if not page then
          return done(nil, page_err)
        end
        vim.list_extend(threads, page.threads or {})
        if type(page.next) == "string" then
          more(page.next)
        else
          first.threads, first.next = threads, nil
          done(first)
        end
      end)
    end
    more(first.next)
  end)
end

function M.thread(thread_id, snapshot, done)
  M.call("inbox.thread", { thread_id = thread_id, snapshot = snapshot }, done)
end

function M.summary(thread, checkout, scope, opts)
  local foreign = opts and opts.foreign_worktree == true or false
  local project_id = type(thread.project_id) == "string" and thread.project_id or nil
  local worktree_id = type(thread.worktree_id) == "string" and thread.worktree_id or nil
  local project = checkout
  if foreign or project_id == nil then
    project = nil
  end
  local tags = {}
  if type(thread.tags) == "table" then
    for _, tag in ipairs(thread.tags) do
      if type(tag) == "string" and tag ~= "" then
        tags[#tags + 1] = tag
      end
    end
  end
  return {
    id = thread.id,
    project_id = project_id,
    worktree_id = worktree_id,
    scope = scope,
    title = one_line(thread.title),
    project = project,
    foreign_worktree = foreign,
    global = project_id == nil,
    unassigned = project_id ~= nil and worktree_id == nil,
    tags = tags,
    status = thread.status,
    draft = thread.status == "draft",
    resolved = thread.status == "resolved",
    unread = thread.unread == true,
    unsent = thread.unsent == true,
    last_seq = thread.last_seq,
    content_seq = thread.content_seq,
    seen_seq = thread.seen_seq,
    created_at = format_time(thread.created_at),
    delivery = type(thread.delivery) == "table" and thread.delivery or nil,
  }
end

function M.messages(messages)
  return vim.tbl_map(function(message)
    local human = message.author_kind == "human"
    local author = human and "You"
      or (type(message.author_label) == "string" and message.author_label ~= "" and one_line(message.author_label))
      or "Agent"
    return { id = message.id, author = author, human = human, at = format_time(message.created_at), body = message.body }
  end, messages or {})
end

function M.title(body)
  return vim.fn.strcharpart(vim.trim(body):match("[^\r\n]+") or "Conversation", 0, 100)
end

function M.create(scope, input, key, done)
  local primary, cap_err = Evidence.capture(input.source, input.references)
  if cap_err then
    return vim.schedule(function()
      done(nil, cap_err)
    end)
  end
  local captures, patch_warning = {}, nil
  if primary then
    captures[1] = primary
    captures[2], patch_warning = Evidence.patch(input.diffview, input.source, input.references)
  end
  local origin = input.source and input.source.origin and input.source.origin:match("^thread:(.+)$")
  local args = {
    key = key or M.key(),
    title = input.title or M.title(input.body),
    body = input.body,
    draft = input.draft,
    origin_thread_id = origin,
    captures = #captures > 0 and captures or nil,
    tags = type(input.tags) == "table" and #input.tags > 0 and input.tags or nil,
  }
  local scope_mode = input.scope_mode or "worktree"
  local ov = scope and scope.override
  if scope_mode == "global" then
    args.global = true
  elseif scope_mode == "unassigned" then
    if ov and type(ov.project_id) == "string" and ov.project_id ~= "" then
      args.project_id = ov.project_id
    else
      args.checkout = scope and scope.checkout or nil
      args.project_only = true
    end
  elseif ov and type(ov.project_id) == "string" and ov.project_id ~= "" then
    args.project_id = ov.project_id
    args.worktree_id = type(ov.worktree_id) == "string" and ov.worktree_id ~= "" and ov.worktree_id or nil
  else
    args.checkout = scope.checkout
  end
  M.call("threads.create", args, function(result, err)
    if result and patch_warning then
      require("commentry.util").warn(patch_warning)
    end
    local id = type(result) == "table" and type(result.thread) == "table" and result.thread.id or nil
    done(id, err, result)
  end)
end

function M.organize(thread_id, patch, key, done)
  local args = {
    key = key or M.key(),
    thread_id = thread_id,
    global = patch.global,
    checkout = patch.checkout,
    project_only = patch.project_only,
    project_id = patch.project_id,
    worktree_id = patch.worktree_id,
    tags = patch.tags,
    add_tags = patch.add_tags,
    remove_tags = patch.remove_tags,
  }
  M.call("threads.organize", args, done)
end

function M.edit_draft(thread_id, body, key, done)
  M.call(
    "threads.edit_draft",
    { key = key or M.key(), thread_id = thread_id, title = M.title(body), body = body },
    done
  )
end

function M.discard_draft(thread_id, key, done)
  M.call("threads.discard_draft", { key = key or M.key(), thread_id = thread_id }, done)
end

function M.reply(thread_id, body, key, done)
  M.call("threads.reply", { key = key or M.key(), thread_id = thread_id, body = body }, done)
end

function M.read_state(thread_id, opts, done)
  M.call(
    "threads.read_state",
    { key = opts.key or M.key(), thread_id = thread_id, seen_seq = opts.seen_seq, unread = opts.unread },
    done
  )
end

function M.resolve(thread_id, resolved, key, done)
  M.call("threads.resolve", { key = key or M.key(), thread_id = thread_id, resolved = resolved }, done)
end

local function location_rows(scope, checkout, items)
  local rows, ids = {}, {}
  for _, item in ipairs(items) do
    local capture = item.capture
    local source = Evidence.source(capture)
    if source and source.kind == "file" then
      local row = ids[item.thread_id]
      if row then
        row.attachments[#row.attachments + 1] =
          { id = capture.id, label = capture.label or source.path, source = source }
      else
        local latest = type(item.latest_message) == "table" and item.latest_message or nil
        local author = latest and (latest.author_kind == "human" and "You" or one_line(latest.author_label or "Agent"))
        row = {
          id = item.thread_id,
          title = one_line(item.title),
          resolved = item.status == "resolved",
          draft = item.status == "draft",
          unread = item.unread == true,
          unsent = item.unsent == true,
          card_message = latest and { author = author, body = latest.body } or nil,
          created_at = format_time(item.created_at),
          project = checkout,
          scope = scope,
          source = source,
          attachments = {},
        }
        ids[item.thread_id], rows[#rows + 1] = row, row
      end
    end
  end
  return rows
end

function M.locations(scope, checkout, path, done)
  local items = {}
  local function page(after)
    local input = M.scope_filter(scope, false)
    input.path, input.limit, input.after = path, 50, after
    M.call("inbox.locations", input, function(result, err)
      if not result then
        return done(nil, err)
      end
      vim.list_extend(items, result.items or {})
      if result.has_more then
        page(result.cursor)
      else
        done(location_rows(scope, checkout, items))
      end
    end)
  end
  page(nil)
end

M.progress, M.save_progress, M.overrides_fingerprint = CLI.progress, CLI.save_progress, CLI.overrides_fingerprint

function M.key()
  return (assert(vim.uv.random(16)):gsub(".", function(byte)
    return ("%02x"):format(byte:byte())
  end))
end

return M
