local Evidence = require("commentry.inbox.v2_evidence")
local Executor = require("commentry.executor")
local M = {}

local function state_path(checkout, scope, whole)
  local key = { checkout }
  if scope then
    key = { checkout, scope.workspace, scope.project_id, scope.identity or "" }
    if scope.worktree_id then
      key[#key + 1] = whole and "whole-project" or scope.worktree_id
    end
  end
  local name = (scope and "progress-" or "binding-") .. vim.fn.sha256(vim.json.encode(key)) .. ".json"
  return vim.fs.joinpath(vim.fn.stdpath("state"), "commentry", "v2", name)
end

local function read(path)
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

local function write(path, data)
  local ok, err = pcall(vim.fn.mkdir, vim.fs.dirname(path), "p", 448)
  if not ok then
    return nil, tostring(err)
  end
  local encoded = vim.json.encode(data)
  local temporary = path .. ".tmp-" .. vim.uv.os_getpid()
  local saved, code = pcall(vim.fn.writefile, { encoded }, temporary, "b")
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

function M.call(scope, route, input, done)
  input = vim.tbl_extend("force", {}, input)
  input.workspace, input.identity = scope.workspace, scope.identity
  return Executor.call("v2." .. route, input, done)
end

local function collect(scope, route, input, first_page, done, current)
  local items = {}
  local function append(page, err)
    if current and not current() then
      return
    end
    if not page then
      done(nil, err)
      return
    end
    vim.list_extend(items, page.items)
    if page.has_more then
      input.after = page.cursor
    elseif type(page.next) == "string" then
      input.after_id = page.next
    else
      done(items)
      return
    end
    M.call(scope, route, input, append)
  end
  append(first_page)
end

local function collect_evidence(scope, thread, first, done, current)
  if not first or not first.has_more then
    done(first)
    return
  end
  local detail, seen = { anchors = {}, comparisons = {}, evidence = {} }, {}
  local function append(page, err)
    if not current() then
      return
    end
    if not page then
      done(nil, err)
      return
    end
    vim.list_extend(detail.anchors, page.anchors)
    vim.list_extend(detail.comparisons, page.comparisons)
    for _, item in ipairs(page.evidence) do
      local id = item.anchor.id
      if not seen[id] then
        detail.evidence[#detail.evidence + 1] = item
        seen[id] = true
      end
    end
    if page.has_more then
      M.call(scope, "inbox.evidence", { thread_id = thread.id, after = page.cursor, snapshot = first.snapshot }, append)
    else
      done(detail)
    end
  end
  append(first)
end

function M.catalog(scope, request, members, done)
  local input = {
    project_id = scope.project_id,
    worktree_id = not request.whole and scope.worktree_id or nil,
    after = request.after,
    paths_after = request.paths_after,
    thread_id = request.requested,
    history = {
      order = "oldest",
      include_evidence = true,
      include_members = next(members) == nil,
      known_content_versions = request.cached,
    },
  }
  if request.default_open then
    input.fallback = {
      order = "catalog",
      open_only = true,
      preferred_id = request.selected,
      pinned_id = request.pinned,
    }
  end
  M.call(scope, "inbox.open", input, function(result, err)
    if not result or result.unchanged then
      done(result, err)
      return
    end
    collect(
      scope,
      "threads.list",
      { project_id = scope.project_id, worktree_id = input.worktree_id, limit = 100 },
      result.catalog,
      function(threads, failure)
        if not threads then
          done(nil, failure)
          return
        end
        result.threads, result.cursor = threads, result.catalog.snapshot
        done(result)
      end
    )
  end)
end

function M.details(scope, thread, members, prefetched, current, done)
  local function hydrate(result, err)
    if not current() then
      return
    end
    if not result then
      done(nil, err)
      return
    end
    result.thread = thread
    collect(
      scope,
      "messages.list",
      { thread_id = thread.id, snapshot = result.history.snapshot, limit = 25 },
      result.history,
      function(messages, message_error)
        if not messages then
          done(nil, message_error)
          return
        end
        result.messages = messages
        local function finish(actors)
          result.members = actors
          collect_evidence(scope, thread, result.detail, function(detail, evidence_error)
            if evidence_error then
              done(nil, evidence_error)
              return
            end
            result.detail = detail
            done(result)
          end, current)
        end
        local function load_members(page, member_error)
          if not current() then
            return
          end
          if not page then
            done(nil, member_error)
            return
          end
          collect(scope, "members.list", { limit = 100 }, page, function(actors, failure)
            if not actors then
              done(nil, failure)
              return
            end
            finish(actors)
          end, current)
        end
        if result.members then
          load_members(result.members)
          return
        end
        for _, item in ipairs(messages) do
          if not members[item.actor_id] then
            M.call(scope, "members.list", { limit = 100 }, load_members)
            return
          end
        end
        finish()
      end,
      current
    )
  end
  if prefetched then
    hydrate(prefetched)
  else
    M.call(scope, "inbox.conversation", {
      project_id = scope.project_id,
      thread_id = thread.id,
      snapshot = thread.last_change,
      history = { order = "oldest", include_evidence = true, include_members = next(members) == nil },
    }, hydrate)
  end
end

local function one_line(value)
  return (value:gsub("[\r\n]", " "))
end

function M.summary(thread, checkout, scope)
  return {
    id = thread.id,
    workspace = scope,
    title = one_line(thread.title),
    project = checkout,
    worktree_id = type(thread.worktree_id) == "string" and thread.worktree_id or nil,
    resolved = thread.resolved,
    unread = thread.unread,
    incoming = thread.last_change,
    content = thread.content_change or thread.last_change,
    pending = thread.pending,
    unsent = thread.unsent,
    delivery = type(thread.delivery) == "string" and thread.delivery or nil,
    delivery_attempt_id = type(thread.delivery_attempt_id) == "string" and thread.delivery_attempt_id or nil,
  }
end

function M.messages(messages, members, actor)
  return vim.tbl_map(function(message)
    local member = members[message.actor_id]
    local agent = type(message.agent) == "string" and message.agent or nil
    local own = actor and message.actor_id == actor and not agent
    return {
      id = message.id,
      revision_id = message.revision_id,
      author = agent or own and "You" or member and one_line(member.name) or "Participant",
      human = not agent and (own or member and member.kind == "person") or false,
      at = type(message.at) == "number" and os.date("!%Y-%m-%dT%H:%M:%SZ", math.floor(message.at / 1000)) or nil,
      body = message.body,
    }
  end, messages)
end

function M.detail(result)
  return Evidence.detail(result.detail or {})
end

function M.title(body)
  return vim.fn.strcharpart(vim.trim(body):match("[^\r\n]+") or "Conversation", 0, 100)
end

function M.create(scope, input, key)
  local capture, start, finish, evidence_err = Evidence.capture(input.source, input.references)
  if evidence_err then
    return nil, evidence_err
  end
  local evidence, patch_warning = {}, nil
  if capture then
    evidence[1] = { artifact = capture, start = start, ["end"] = finish }
    local patch
    patch, patch_warning = Evidence.patch(input.diffview, input.source, input.references)
    if patch then
      evidence[#evidence + 1] = { artifact = patch }
    end
  end
  local origin = input.source and input.source.origin and input.source.origin:match("^thread:(.+)$")
  local args = {
    key = key,
    title = M.title(input.body),
    project_id = not scope.checkout and scope.project_id or nil,
    checkout = scope.checkout,
    pending = input.pending,
    message = { body = input.body },
    origin = origin and { thread_id = origin } or nil,
    evidence = #evidence > 0 and evidence or nil,
  }
  local result, err = M.call(scope, args.evidence and "threads.capture" or "threads.create", args)
  if result and patch_warning then
    require("commentry.util").warn(patch_warning)
  end
  return result and result.id or nil, err, result
end

function M.change(scope, thread, input)
  local revision = thread.messages and thread.messages[1] and thread.messages[1].revision_id
  local params = { thread_id = thread.id, key = input.key or M.key() }
  if input.kind == "edit-pending" then
    params.expected_revision, params.body, params.title = revision, input.body, M.title(input.body)
    return M.call(scope, "threads.edit_draft", params)
  end
  if input.kind == "discard-pending" then
    params.expected_revision = revision
    return M.call(scope, "threads.discard_draft", params)
  end
  return nil, "Unsupported v2 inbox action: " .. input.kind
end

function M.get(scope, id, checkout)
  local result, err = M.call(scope, "threads.get", { thread_id = id })
  if not result then
    return nil, err
  end
  local row = M.summary(result.thread, checkout, scope)
  local history, history_err = M.call(scope, "messages.list", { thread_id = id, snapshot = row.incoming, limit = 1 })
  if not history then
    return nil, history_err
  end
  row.messages = M.messages(history.items, {})
  return row
end

local function location_rows(scope, checkout, items)
  local rows, ids = {}, {}
  for _, item in ipairs(items) do
    local source = Evidence.source(item)
    if source and source.kind == "file" then
      local row = ids[item.id]
      if row then
        row.attachments[#row.attachments + 1] = { id = item.anchor.id, label = item.version.name, source = source }
      else
        row = {
          id = item.id,
          title = one_line(item.title),
          resolved = item.resolved,
          pending = item.pending,
          card_message = item.latest and { author = one_line(item.latest.author), body = item.latest.body },
          created_at = os.date("!%Y-%m-%dT%H:%M:%SZ", math.floor(item.created_at / 1000)),
          project = checkout,
          workspace = scope,
          source = source,
          attachments = {},
        }
        ids[item.id] = row
        rows[#rows + 1] = row
      end
    end
  end
  return rows
end

function M.locations(scope, checkout, path, done)
  local input = { project_id = scope.project_id, worktree_id = scope.worktree_id, limit = 8, path = path }
  M.call(scope, "threads.locations", input, function(page, err)
    if not page then
      done(nil, err)
      return
    end
    collect(scope, "threads.locations", input, page, function(items, failure)
      done(items and location_rows(scope, checkout, items), failure)
    end)
  end)
end

function M.lookup(checkout)
  local scope, err = read(state_path(checkout))
  if not scope then
    return nil, err
  end
  if
    type(scope.workspace) ~= "string"
    or scope.workspace == ""
    or type(scope.project_id) ~= "string"
    or scope.project_id == ""
    or (scope.identity ~= nil and type(scope.identity) ~= "string")
  then
    return nil, "Invalid v2 workspace or project binding"
  end
  return scope
end

function M.automatic(checkout, provision, done)
  local args = { "scope", "--project", checkout }
  if provision then
    args[#args + 1] = "--provision"
  end
  local function normalize(scope, err)
    if scope and scope.checkout then
      if scope.worktree_id and scope.project_id then
        local bound, binding_err = M.lookup(checkout)
        if bound or binding_err then
          return bound, binding_err
        end
        write(state_path(checkout), scope)
      end
      scope.worktree_id = scope.worktree_id or scope.checkout.worktree_key
    end
    return scope, err
  end
  local command = require("commentry.inbox.store").command
  if done then
    return command(args, nil, function(scope, err)
      done(normalize(scope, err))
    end)
  end
  return normalize(command(args))
end

function M.save_automatic(checkout, scope, result)
  local saved = vim.tbl_extend("force", scope, {
    project_id = result.project_id,
    worktree_id = result.worktree_id,
  })
  return write(state_path(checkout), saved)
end

function M.choose_project(bind, report_error)
  local list, err = Executor.call("v2.workspaces.list", { limit = 100 })
  if not list then
    return report_error(err)
  end
  if #list.items == 0 then
    return report_error("Link your Executor account to a Commentry workspace first")
  end
  local function project(workspace)
    if not workspace then
      return
    end
    local scope = { workspace = workspace.workspace, identity = workspace.identity }
    local projects, after = {}, nil
    repeat
      local page, failure = M.call(scope, "projects.list", { limit = 100, after_id = after })
      if not page then
        return report_error(failure)
      end
      vim.list_extend(projects, page.items)
      after = type(page.next) == "string" and page.next or nil
    until not after
    if #projects == 0 then
      return report_error("This Commentry workspace has no projects")
    end
    local function choose(item)
      if item then
        scope.project_id = item.id
        bind(scope)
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
  end
  local workspaces, after = list.items, list.next
  while type(after) == "string" do
    local page, failure = Executor.call("v2.workspaces.list", { limit = 100, after_id = after })
    if not page then
      return report_error(failure)
    end
    vim.list_extend(workspaces, page.items)
    after = page.next
  end
  if #workspaces == 1 then
    project(workspaces[1])
  else
    vim.ui.select(workspaces, {
      prompt = "Commentry workspace",
      format_item = function(item)
        return item.name
      end,
    }, project)
  end
end

function M.bind(checkout, scope)
  local result, err = M.call(scope, "threads.list", { project_id = scope.project_id, limit = 1 })
  if not result then
    return nil, err
  end
  return write(state_path(checkout), scope)
end

function M.unbind(checkout)
  local ok, err, code = vim.uv.fs_unlink(state_path(checkout))
  return ok or code == "ENOENT", code ~= "ENOENT" and err or nil
end

function M.progress(checkout, scope, whole)
  return read(state_path(checkout, scope, whole))
end

-- Bindings and progress have separate files so a running view cannot replace
-- a new checkout binding while persisting its previous scope's cursor.
function M.save_progress(checkout, scope, progress, whole)
  return write(state_path(checkout, scope, whole), progress)
end

function M.key()
  local random = assert(vim.uv.random(16))
  return (random:gsub(".", function(byte)
    return ("%02x"):format(byte:byte())
  end))
end

return M
