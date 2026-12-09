-- Local stdio client. The Commentry binary, not Neovim, speaks MCP.
local M = {}
local active
local recovery = "Inspect the inbox before retrying a write."
local frame_limit = 16 * 1024 * 1024

local function close(peer, err)
  if peer ~= active then
    return
  end
  active, peer.prompt = nil, nil
  pcall(vim.fn.chanclose, peer.job, "stdin")
  for _, done in pairs(peer.pending) do
    vim.schedule(function()
      done(nil, err)
    end)
  end
  peer.pending = {}
end

local function send(peer, message)
  local ok, count = pcall(vim.fn.chansend, peer.job, vim.json.encode(message) .. "\n")
  if not ok or count == 0 then
    close(peer, "Commentry client disconnected. " .. recovery)
  end
end

local function prompt(peer, id, request)
  peer.prompt = id
  local function live()
    return peer == active and peer.prompt == id
  end
  local function answer(action, content)
    if live() then
      peer.prompt = nil
      send(peer, { method = "answer", prompt_id = id, answer = { action = action, content = content } })
    end
  end
  vim.schedule(function()
    if not live() then
      return
    end
    if request.approvalUrl then
      local title = request.message .. "\n" .. request.approvalUrl
      vim.ui.select({ "Resume after responding in the browser", "Cancel" }, { prompt = title }, function(_, index)
        answer(index == 1 and "accept" or "cancel")
      end)
    elseif request.kind == "approval" then
      vim.ui.select({ "Approve", "Decline" }, { prompt = request.message }, function(_, index)
        answer(index == 1 and "accept" or index == 2 and "decline" or "cancel")
      end)
    else
      local fields = table.concat(request.fields, ", ")
      local function input()
        if not live() then
          return
        end
        vim.ui.input(
          { prompt = request.message .. " (JSON object: " .. fields .. "): ", default = "{}" },
          function(text)
            if text == nil then
              answer("cancel")
              return
            end
            local ok, content = pcall(vim.json.decode, text)
            if ok and type(content) == "table" and not vim.islist(content) then
              answer("accept", content)
            else
              vim.notify("Enter a JSON object to answer Executor", vim.log.levels.WARN)
              vim.schedule(input)
            end
          end
        )
      end
      input()
    end
  end)
end

local function receive(peer, line)
  local ok, packet = pcall(vim.json.decode, line)
  if not ok or type(packet) ~= "table" then
    return false
  end
  if type(packet.id) == "number" then
    local done = peer.pending[packet.id]
    peer.pending[packet.id] = nil
    if done then
      done(packet.result, packet.error)
    end
  elseif type(packet.prompt_id) == "number" then
    if packet.dismiss and packet.prompt_id == peer.prompt then
      peer.prompt = nil
    elseif type(packet.prompt) == "table" then
      prompt(peer, packet.prompt_id, packet.prompt)
    end
  else
    return false
  end
  return true
end

local function configured_host()
  local config = package.loaded["commentry.config"]
  local host = type(config) == "table" and type(config.executor) == "table" and config.executor.host or nil
  if type(host) == "string" then
    return vim.trim(host)
  end
  return ""
end

local function start()
  local executable = vim.fn.exepath("commentry")
  if executable == "" then
    return nil, "Install the local Commentry CLI and add it to PATH"
  end
  local env_host = vim.trim(vim.env.COMMENTRY_EXECUTOR_HOST or "")
  local config_host = configured_host()
  local key = {
    executable,
    vim.fn.exepath("executor"),
    env_host,
    config_host,
    vim.env.EXECUTOR_HOST or "",
    vim.env.COMMENTRY_INBOX_DIR or "",
  }
  if active then
    if vim.deep_equal(active.key, key) then
      return active
    end
    close(active, "Executor settings changed. " .. recovery)
  end
  local argv = { executable, "executor-client" }
  if env_host == "" and config_host ~= "" then
    vim.list_extend(argv, { "--host", config_host })
  end
  local peer = { key = key, tail = "", stderr = "", pending = {}, next = 0 }
  local job = vim.fn.jobstart(argv, {
    on_stdout = function(_, data)
      if peer ~= active then
        return
      end
      data[1] = peer.tail .. data[1]
      peer.tail = data[#data]
      local valid = #peer.tail <= frame_limit
      for i = 1, #data - 1 do
        if not valid or peer ~= active then
          break
        end
        valid = #data[i] <= frame_limit and receive(peer, data[i])
      end
      if not valid then
        close(peer, "Invalid Commentry client response. " .. recovery)
      end
    end,
    on_stderr = function(_, data)
      peer.stderr = (peer.stderr .. table.concat(data, "\n")):sub(-4096)
    end,
    on_exit = function(_, code)
      local detail = vim.trim(peer.stderr)
      local err = ("Commentry client exited (%d). %s"):format(code, recovery)
      if detail ~= "" then
        err = err .. " " .. detail
      end
      close(peer, err)
    end,
  })
  if job <= 0 then
    return nil, "Unable to start the installed Commentry CLI"
  end
  peer.job, active = job, peer
  return peer
end

vim.api.nvim_create_autocmd("VimLeavePre", {
  once = true,
  group = vim.api.nvim_create_augroup("CommentryExecutorClient", { clear = true }),
  callback = function()
    if active then
      close(active, "Neovim closed. " .. recovery)
    end
  end,
})

function M.request(params, done)
  done = done or function() end
  local peer, err = start()
  if not peer then
    vim.schedule(function()
      done(nil, err)
    end)
    return
  end
  peer.next = peer.next + 1
  local id = peer.next
  params.id = id
  peer.pending[id] = done
  send(peer, params)
  return id
end

function M.cancel(id)
  if active and id and active.pending[id] then
    active.pending[id] = nil
    send(active, { method = "cancel", id = id })
  end
end

return M
