-- Async agent discovery, selection, and lease-free COMMENTRY_BATCH delivery.
local Api = require("commentry.inbox.api")
local CLI = require("commentry.inbox.cli")
local Util = require("commentry.util")
local M = {}

local function non_empty(value)
  return type(value) == "string" and value ~= "" and value or nil
end

local function confirmed_recipient(status)
  if type(status) ~= "table" or type(status.agent) ~= "table" then
    return nil
  end
  if status.state == "detached" or status.state == "offline" then
    return nil
  end
  local target_id = non_empty(status.agent.id)
  if not target_id then
    return nil
  end
  local session = non_empty(status.session)
  if status.transport == "pi-native" then
    if not session then
      return nil
    end
    return { target = target_id, session = session }
  end
  if status.transport == "rex" then
    return { target = target_id, session = session or target_id }
  end
  if not session then
    return nil
  end
  return { target = target_id, session = session }
end

function M.format_batch(items)
  local payload = vim.tbl_map(function(item)
    return {
      thread_id = item.thread_id,
      delivery_id = item.delivery_id,
      generation = item.generation,
    }
  end, items)
  return table.concat({
    "COMMENTRY_BATCH",
    "A Commentry delivery is waiting for this session. Use the Commentry skill and Executor tools.",
    "For each item, call deliveries.ack with delivery_id, generation, and a durable key. It transitions sent to working and returns the pinned delivery, thread, messages, and captures; stop if it fails due to a stale generation or inactive delivery.",
    "Save your answer with deliveries.finish using delivery_id, generation, body, optional harness, and a durable key. Leave captures, read state, and thread resolution unchanged.",
    vim.json.encode({ items = payload }),
  }, "\n")
end

local function submit_notice(project, recipient, items, mode, done)
  local notice = M.format_batch(items)
  local args = { "--mode", mode or "queue" }
  if recipient.target then
    vim.list_extend(args, { "--target", recipient.target })
  end
  if recipient.session then
    vim.list_extend(args, { "--session", recipient.session })
  end
  CLI.agent("deliver", project, args, { stdin = notice, timeout = 120000 }, function(result, err)
    if result then
      Util.info("Notification submitted. This does not prove the agent fetched it.")
    else
      Util.warn((err or "Agent delivery failed") .. ". The delivery is saved; press s to resend or a to inspect.")
    end
    if done then
      done()
    end
  end)
end

function M.send(project, scope, thread_id, mode, done, expected_scope)
  mode = mode or "queue"
  CLI.agent("status", project, nil, nil, function(status, status_err)
    if not status then
      Util.warn((status_err or "Unable to inspect local agent") .. ". Inspect the inbox before retrying.")
      if done then
        done()
      end
      return
    end
    local recipient = confirmed_recipient(status)
    if mode == "steer" and not recipient then
      Util.warn("Attach an active agent before using steer mode.")
      if done then
        done()
      end
      return
    end
    local input = thread_id and (expected_scope and Api.scope_filter(scope, expected_scope) or {})
      or Api.scope_filter(scope, false)
    if thread_id then
      input.thread_id = thread_id
    end
    input.key = Api.key()
    input.mode = mode
    input.target_session = recipient and recipient.session or nil
    Api.call("deliveries.send", input, function(result, err)
      if not result then
        Util.warn((err or "Delivery not confirmed") .. ". Inspect the inbox before retrying.")
        if done then
          done()
        end
        return
      end
      local items = result.items or {}
      if #items == 0 then
        Util.info("No outstanding work to send.")
        if done then
          done()
        end
        return
      end
      if not recipient then
        Util.info(("%d saved for delivery. Press S to attach an agent."):format(#items))
        if done then
          done()
        end
        return
      end
      submit_notice(project, recipient, items, mode, done)
    end)
  end)
end

function M.deliver_queued(project, scope, done)
  CLI.agent("status", project, nil, nil, function(status, status_err)
    if not status then
      Util.warn(status_err or "Unable to inspect local agent")
      if done then
        done()
      end
      return
    end
    local recipient = confirmed_recipient(status)
    if not recipient then
      Util.warn("No active agent attached. Press S to attach a running agent.")
      if done then
        done()
      end
      return
    end
    local input = Api.scope_filter(scope, false)
    input.key = Api.key()
    input.target_session = recipient.session
    Api.call("deliveries.deliver_queued", input, function(result, err)
      if not result then
        Util.warn(err or "Unable to dispatch queued deliveries")
        if done then
          done()
        end
        return
      end
      local items = result.items or {}
      if #items == 0 then
        Util.info("No queued deliveries to send.")
        if done then
          done()
        end
        return
      end
      submit_notice(project, recipient, items, items[1].mode or "queue", done)
    end)
  end)
end

function M.cancel(thread, done)
  local delivery = thread and thread.delivery
  if delivery and delivery.state ~= "queued" then
    Util.info("Delivery is already " .. delivery.state .. ". Use s to resend or overwrite.")
    return
  end
  local input = {
    key = Api.key(),
    queued_only = true,
  }
  if type(delivery) == "table" and type(delivery.id) == "string" and delivery.id ~= "" then
    input.delivery_id = delivery.id
    if type(delivery.generation) == "number" then
      input.generation = delivery.generation
    end
  else
    input.thread_id = thread.id
  end
  Api.call("deliveries.cancel", input, function(result, err)
    if result then
      Util.info("Queued delivery canceled.")
      if done then
        done()
      end
    else
      Util.error(err or "No queued delivery to cancel")
    end
  end)
end

function M.status(project, done)
  CLI.agent("status", project, nil, nil, done)
end

local function agent_label(item)
  local name = non_empty(item.name) or non_empty(item.rex_block) or item.id
  local prefix = non_empty(item.harness)
  if prefix and name:sub(1, #prefix + 3) ~= (prefix .. " / ") then
    return prefix .. " / " .. name
  end
  return name
end

function M.choose(project, scope, done)
  CLI.agent("list", project, nil, nil, function(discovery, err)
    if not discovery then
      Util.error(err)
      return
    end
    local sessions = discovery.sessions or {}
    if #sessions == 0 then
      local extra = discovery.errors and #discovery.errors > 0 and (" " .. table.concat(discovery.errors, " ")) or ""
      Util.warn("No running agents found in this project. Load integrations/rex/agents.lua in Rex." .. extra)
      return
    end
    vim.ui.select(sessions, {
      prompt = "Attach existing agent",
      format_item = function(item)
        local tail = item.rex_block and (" / " .. item.rex_block:sub(-8)) or ""
        return agent_label(item) .. tail
      end,
    }, function(choice)
      if not choice then
        return
      end
      CLI.agent("select", project, { choice.id }, nil, function(selected, select_err)
        if not selected then
          Util.error(select_err)
          return
        end
        Util.info("Attached to " .. agent_label(choice))
        M.deliver_queued(project, scope, done)
      end)
    end)
  end)
end

function M.controls(project, scope, done)
  CLI.agent("status", project, nil, nil, function(status, err)
    if not status then
      Util.error(err)
      return
    end
    if status.state == "detached" or not status.agent then
      M.choose(project, scope, done)
      return
    end
    local label = agent_label(status.agent) .. " / " .. status.state
    local actions = {}
    if non_empty(status.agent.rex_block) then
      actions[#actions + 1] = "Focus existing terminal"
    end
    vim.list_extend(actions, { "Deliver queued work", "Choose another session", "Detach" })
    vim.ui.select(actions, {
      prompt = label,
    }, function(choice)
      if not choice then
        return
      end
      if choice == "Choose another session" then
        M.choose(project, scope, done)
      elseif choice == "Detach" then
        CLI.agent("detach", project, { status.agent.id }, nil, function(detached, detach_err)
          if not detached then
            Util.error(detach_err)
          else
            Util.info("Detached from agent.")
          end
        end)
      elseif choice == "Deliver queued work" then
        M.deliver_queued(project, scope, done)
      else
        CLI.agent("focus", project, nil, nil, function(focused, focus_err)
          if not focused then
            Util.error(focus_err)
          end
        end)
      end
    end)
  end)
end

return M
