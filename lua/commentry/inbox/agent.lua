local Store = require("commentry.inbox.store")
local Util = require("commentry.util")
local V2 = require("commentry.inbox.v2")
local M = {}

local function workspace_args(project, scope, command)
  local args =
    { "agent", "--project", project, command, "--workspace", scope.workspace, "--project-id", scope.project_id }
  if scope.worktree_id then
    vim.list_extend(args, { "--worktree-id", scope.worktree_id })
  end
  if scope.identity then
    vim.list_extend(args, { "--identity", scope.identity })
  end
  return args
end

function M.workspace_delivery(project, scope, action, id, mode, done, attempt)
  local args = vim.list_extend(workspace_args(project, scope, "inbox-v2"), { "--action", action })
  if id then
    vim.list_extend(args, { "--thread", id })
  end
  if mode then
    vim.list_extend(args, { "--mode", mode })
  end
  if attempt then
    vim.list_extend(args, { "--attempt-id", attempt })
  end
  Store.command(args, { timeout = 120000 }, function(result, err)
    if not result then
      Util.warn((err or "Delivery not confirmed") .. ". Inspect the inbox before retrying.")
    elseif result.failed > 0 then
      Util.warn(table.concat(result.errors, "\n"))
    elseif result.queued > 0 then
      Util.info(("%d sent, %d saved for delivery"):format(result.sent, result.queued))
    elseif result.sent > 0 then
      Util.info("Notification submitted. This does not prove the agent fetched it.")
    else
      Util.info("No outstanding work for this action. Use s to send new comments.")
    end
    if done then
      done()
    end
  end)
end

function M.send_v2(project, scope, id, mode, done)
  M.workspace_delivery(project, scope, "send", id, mode, done)
end

function M.cancel_v2(thread, done)
  local scope = thread.workspace
  V2.call(
    scope,
    "requests.pending",
    { project_id = scope.project_id, thread_id = thread.id, limit = 1 },
    function(page, err)
      if not page then
        Util.error(err)
        return
      end
      local request = page.items[1]
      if not request then
        Util.info("No pending request to remove")
        return
      end
      V2.call(
        scope,
        "requests.cancel",
        { request_id = request.id, pending_only = true, key = "cancel/" .. request.id },
        function(result, failure)
          if result then
            done()
          else
            Util.error(failure)
          end
        end
      )
    end
  )
end

local function target(project, scope, action, id)
  local args = workspace_args(project, scope, "workspace-target")
  vim.list_extend(args, { action, id })
  return Store.command(args)
end

function M.status(project, scope)
  return target(project, scope, "status")
end

function M.choose(project, workspace, done)
  local discovery, err = target(project, workspace, "list")
  if not discovery then
    Util.error(err)
    return
  end
  if #discovery.sessions == 0 then
    Util.warn(
      "No running agents found in this project. Load integrations/rex/agents.lua in Rex. "
        .. table.concat(discovery.errors, " ")
    )
    return
  end
  vim.ui.select(discovery.sessions, {
    prompt = "Attach existing agent",
    format_item = function(item)
      return item.harness .. " / " .. (item.name or item.rex_block) .. " / " .. item.rex_block:sub(-8)
    end,
  }, function(choice)
    if not choice then
      return
    end
    local result, attach_err = target(project, workspace, "select", choice.id)
    if not result then
      Util.error(attach_err)
      return
    end
    Util.info("Attached to " .. choice.harness .. " / " .. (choice.name or choice.rex_block))
    M.workspace_delivery(project, workspace, "dispatch", nil, nil, done)
  end)
end

function M.controls(project, workspace, done)
  local status, err = M.status(project, workspace)
  if not status then
    Util.error(err)
    return
  end
  if status.state == "detached" then
    M.choose(project, workspace, done)
    return
  end
  vim.ui.select({ "Focus existing terminal", "Deliver pending requests", "Choose another session", "Detach" }, {
    prompt = (status.agent.name or status.agent.rex_block) .. " / " .. status.state,
  }, function(choice)
    if not choice then
      return
    end
    if choice == "Choose another session" then
      M.choose(project, workspace, done)
      return
    end
    if choice == "Detach" then
      local detached, detach_err = target(project, workspace, "detach", status.agent.id)
      if not detached then
        Util.error(detach_err)
      end
      return
    end
    if choice == "Deliver pending requests" then
      M.workspace_delivery(project, workspace, "dispatch", nil, nil, done)
      return
    end
    local result, control_err = target(project, workspace, "focus")
    if not result then
      Util.error(control_err)
    end
  end)
end

return M
