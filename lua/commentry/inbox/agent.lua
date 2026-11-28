local Store = require("commentry.inbox.store")
local Util = require("commentry.util")
local V2 = require("commentry.inbox.v2")
local M = {}

local function delivery_message(sent)
  if sent == 0 then
    return "Nothing new to send. There are no pending requests."
  end
  return "Sent " .. sent .. " request(s)."
end

local function queue_and_dispatch(id)
  local receipt, err = Store.enqueue(id)
  if not receipt or receipt.status ~= "pending" then
    return receipt, err
  end
  local thread, read_err = Store.get(id)
  if not thread then
    receipt.delivery_error = read_err
    return receipt
  end
  local delivered, delivery_err = Store.command({
    "agent",
    "--project",
    thread.project,
    "dispatch",
    "--thread",
    thread.id,
    "--queue-id",
    receipt.id,
  })
  local current, refresh_err = Store.get(id)
  for _, item in ipairs(current and current.queue or {}) do
    if item.id == receipt.id then
      item.skipped = receipt.skipped and (not delivered or delivered.sent == 0)
      item.delivery_error = delivery_err
      return item
    end
  end
  receipt.delivery_error = delivery_err or refresh_err
  return receipt
end

function M.send(id, mode)
  local result, err
  if mode == "queue" then
    result, err = queue_and_dispatch(id)
  elseif mode == "steer" then
    local thread
    thread, err = Store.get(id)
    if not thread then
      return nil, err
    end
    result, err = Store.command({ "agent", "--project", thread.project, "steer", id })
  else
    return nil, "Unknown send mode"
  end
  if result and result.delivery_error then
    Util.warn("Request saved. " .. result.delivery_error)
  end
  return result, err
end

-- Compare human message IDs with immutable delivery snapshots. Agent replies
-- alone must not start another round of work when sending a project's inbox.
local function needs_delivery(thread)
  if thread.resolved then
    return false
  end
  local latest
  for _, message in ipairs(thread.messages) do
    if message.author == "You" then
      latest = message.id
    end
  end
  if not latest then
    return false
  end
  for _, request in ipairs(thread.queue) do
    local encoded = request.message:match("\n({.*})$")
    local ok, payload = pcall(vim.json.decode, encoded or "")
    if ok and type(payload) == "table" and type(payload.messages) == "table" then
      for _, message in ipairs(payload.messages) do
        if
          message.id == latest
          and (request.status == "claimed" or request.status == "complete" or request.status == "failed")
        then
          return false
        end
      end
    end
  end
  return true
end

function M.send_all(project)
  if not project or project == "" then
    return nil, "Send all requires a project"
  end
  local threads, err = Store.list(project)
  if not threads then
    return nil, err
  end
  local result = { sent = 0, queued = 0, skipped = 0, failed = 0, errors = {} }
  local ids = {}
  for _, thread in ipairs(threads) do
    if needs_delivery(thread) then
      local request, send_err = Store.enqueue(thread.id)
      if not request or request.delivery_error then
        result.failed = result.failed + 1
        result.errors[#result.errors + 1] = thread.title
          .. ": "
          .. (send_err or (request and request.delivery_error) or "Send failed")
      elseif request.status == "pending" then
        result.queued = result.queued + 1
        ids[#ids + 1] = request.id
      elseif request.skipped then
        result.skipped = result.skipped + 1
      else
        result.sent = result.sent + 1
      end
    else
      result.skipped = result.skipped + 1
    end
  end
  if #ids > 0 then
    local args = { "agent", "--project", project, "dispatch-batch" }
    for _, id in ipairs(ids) do
      vim.list_extend(args, { "--queue-id", id })
    end
    local receipt, dispatch_err = Store.command(args)
    if receipt then
      result.sent = result.sent + receipt.sent
      result.queued = result.queued - receipt.sent
    end
    if not receipt or receipt.delivery_error then
      result.failed = result.failed + result.queued
      result.queued = 0
      result.errors[#result.errors + 1] = dispatch_err
        or (receipt and receipt.delivery_error)
        or "Batch delivery failed"
    end
  end
  return result
end

function M.workspace_delivery(project, scope, action, id, mode, done, attempt)
  local args = {
    "agent",
    "--project",
    project,
    "inbox-v2",
    "--workspace",
    scope.workspace,
    "--project-id",
    scope.project_id,
    "--action",
    action,
  }
  if scope.identity then
    vim.list_extend(args, { "--identity", scope.identity })
  end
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

function M.status(project)
  return Store.command({ "agent", "--project", project, "status" })
end

function M.choose(project, workspace, done)
  local discovery, err = Store.command({ "agent", "--project", project, "list" })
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
    local args = { "agent", "--project", project, "attach", choice.id }
    if workspace then
      args[#args + 1] = "--select-only"
    end
    local result, attach_err = Store.command(args)
    if not result then
      Util.error(attach_err)
    elseif workspace then
      Util.info("Attached to " .. choice.harness .. " / " .. (choice.name or choice.rex_block))
      M.workspace_delivery(project, workspace, "dispatch", nil, nil, done)
    elseif result.delivery_error then
      Util.warn("Session selected. " .. result.delivery_error)
    else
      Util.info(
        delivery_message(result.sent) .. " Attached to " .. choice.harness .. " / " .. (choice.name or choice.rex_block)
      )
    end
  end)
end

function M.controls(project, workspace, done)
  local status, err = M.status(project)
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
      local detached, detach_err = Store.detach(project, status.agent.id)
      if not detached then
        Util.error(detach_err)
      end
      return
    end
    local action = choice == "Deliver pending requests" and "dispatch" or "focus"
    if workspace and action == "dispatch" then
      M.workspace_delivery(project, workspace, action, nil, nil, done)
      return
    end
    local result, control_err = Store.command({ "agent", "--project", project, action })
    if not result then
      Util.error(control_err)
    elseif action == "dispatch" then
      Util.info(delivery_message(result.sent))
    end
  end)
end

return M
