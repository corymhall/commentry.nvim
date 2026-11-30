-- Standalone UI, embedded in the Go CLI so installed captures need no plugin path.
local options = vim.json.decode(table.concat(vim.fn.readfile(vim.env.COMMENTRY_CAPTURE_CONFIG), "\n"))
vim.cmd("silent! tabonly | silent! only | enew")
vim.o.laststatus = 2
vim.o.showmode = false
vim.o.ruler = false
vim.o.showcmd = false
vim.opt.fillchars:append({ eob = " " })
local body = vim.api.nvim_get_current_buf()
local body_win = vim.api.nvim_get_current_win()
vim.bo[body].buftype = "nofile"
vim.bo[body].bufhidden = "hide"
vim.bo[body].swapfile = false
vim.bo[body].filetype = "markdown"
vim.api.nvim_buf_set_name(body, "Commentry comment")
vim.wo[body_win].wrap = true
vim.wo[body_win].number = false
vim.wo[body_win].relativenumber = false
vim.wo[body_win].list = false
local preview, preview_win
local thread, destination, send_error
local key, previous, attempted
local function header()
  vim.wo[body_win].winbar = " Comment / Worktree inbox / "
    .. vim.fn.fnamemodify(options.project, ":t"):gsub("%%", "%%%%")
  vim.wo[body_win].statusline = " Ctrl-s Save  Ctrl-d Save + queue  Ctrl-p Project  :q Cancel"
end
header()
if options.text ~= nil then
  vim.cmd("aboveleft split")
  preview, preview_win = vim.api.nvim_get_current_buf(), vim.api.nvim_get_current_win()
  -- A split initially shares its buffer with the body. Give it a fresh buffer.
  preview = vim.api.nvim_create_buf(false, true)
  vim.api.nvim_win_set_buf(preview_win, preview)
  vim.api.nvim_buf_set_lines(preview, 0, -1, false, vim.split(options.text, "\n", { plain = true }))
  vim.bo[preview].modifiable = false
  vim.bo[preview].bufhidden = "wipe"
  vim.wo[preview_win].winbar = " Captured text"
  vim.wo[preview_win].statusline = " Clipboard snapshot"
  vim.wo[preview_win].wrap = false
  vim.wo[preview_win].number = false
  vim.wo[preview_win].relativenumber = false
  vim.wo[preview_win].list = false
  vim.api.nvim_win_set_height(preview_win, math.max(2, math.min(8, math.floor(vim.o.lines / 3))))
  vim.api.nvim_set_current_win(body_win)
end
local function request(route, input)
  local path = "tools.commentry.v2." .. route
  local launched, result = pcall(function()
    return vim
      .system({ "executor", "call", path, "--input-file", "-" }, {
        text = true,
        stdin = vim.json.encode(input),
        env = { COMMENTRY_INBOX_DIR = options.directory },
      })
      :wait(35000)
  end)
  if not launched then
    vim.notify("Unable to run Executor. Install the official CLI and add executor to PATH.", vim.log.levels.ERROR)
    return
  end
  local ok, reply = pcall(vim.json.decode, result.stdout or "")
  reply = ok and type(reply) == "table" and reply or {}
  local execution = type(reply.execution) == "table" and reply.execution or {}
  local outcome = type(execution.value) == "table" and execution.value or {}
  if result.code == 0 and reply.status == "completed" and execution.ok and outcome.ok and outcome.path == path then
    return outcome.value
  end
  local err = reply.error or execution.error or outcome.error
  if reply.status == "approval-required" or reply.status == "input-required" then
    err = ("Executor %s (%s). Continue with executor resume."):format(reply.status, reply.requestId or "?")
  elseif type(err) == "table" then
    err = err.message
  end
  local stderr = vim.trim(result.stderr or "")
  vim.notify(
    type(err) == "string" and err or (stderr ~= "" and stderr or "Check the inbox before retrying this Executor call."),
    vim.log.levels.ERROR
  )
end

local function local_command(args)
  local argv = { "commentry", "--directory", options.directory }
  vim.list_extend(argv, args)
  local launched, result = pcall(function()
    return vim.system(argv, { text = true }):wait(40000)
  end)
  if not launched then
    return nil, "Unable to run commentry. Check that the local CLI is on PATH."
  end
  local ok, value = pcall(vim.json.decode, result.stdout or "")
  if ok and type(value) == "table" then
    if result.code == 0 and value.ok then
      return value.result
    end
    return nil, value.error or "Local Commentry command failed."
  end
  local stderr = vim.trim(result.stderr or "")
  return nil, stderr ~= "" and stderr or "Local Commentry command failed."
end
local function save_thread()
  local text = table.concat(vim.api.nvim_buf_get_lines(body, 0, -1, false), "\n")
  if vim.trim(text) == "" then
    vim.notify("Enter a comment first", vim.log.levels.WARN)
    return
  end
  if not destination then
    local err
    destination, err = local_command({ "scope", "--project", options.project, "--provision" })
    if not destination then
      vim.notify(err, vim.log.levels.ERROR)
      return
    end
  end
  if text ~= previous then
    key = (assert(vim.uv.random(16)):gsub(".", function(byte)
      return ("%02x"):format(byte:byte())
    end))
    previous = text
  end
  local input = {
    workspace = destination.workspace,
    identity = destination.identity,
    project_id = not destination.checkout and destination.project_id or nil,
    checkout = destination.checkout,
    key = key,
    title = vim.fn.strcharpart(vim.trim(text):match("[^\r\n]+") or "Conversation", 0, 100),
    message = { body = text },
    pending = true,
  }
  if options.text and options.text ~= "" then
    input.evidence = {
      {
        artifact = {
          name = "Captured text",
          encoding = "text",
          media_type = "text/plain",
          data = options.text,
          capture = { origin = "clipboard" },
        },
      },
    }
  end
  local result = request(input.evidence and "threads.capture" or "threads.create", input)
  if result then
    destination.project_id = result.project_id or destination.project_id
    destination.worktree_id = result.worktree_id or destination.worktree_id
    vim.bo[body].modifiable = false
    return result.id
  end
end

local function save(queue)
  thread = thread or save_thread()
  if not thread then
    return
  end
  if queue and not attempted then
    attempted = true
    local args = {
      "agent",
      "--project",
      options.project,
      "inbox-v2",
      "--workspace",
      destination.workspace,
      "--project-id",
      destination.project_id,
      "--action",
      "send",
      "--thread",
      thread,
    }
    if destination.identity then
      vim.list_extend(args, { "--identity", destination.identity })
    end
    if destination.worktree_id then
      vim.list_extend(args, { "--worktree-id", destination.worktree_id })
    end
    local result, err = local_command(args)
    send_error = err or (result and result.failed > 0 and table.concat(result.errors, "\n"))
  end
  if queue and send_error then
    vim.wo[body_win].statusline = " Saved / delivery failed. Inspect inbox. Ctrl-s Close"
    vim.notify("Comment saved. " .. send_error .. " Inspect :Commentry inbox before retrying.", vim.log.levels.WARN)
    return
  end
  vim.cmd("qa!")
end
for key, action in pairs({
  ["<C-s>"] = function()
    save(false)
  end,
  ["<C-d>"] = function()
    save(true)
  end,
  ["<C-p>"] = function()
    if thread then
      return
    end
    vim.ui.input({ prompt = "Project directory: ", default = options.project, completion = "dir" }, function(value)
      if value and value ~= "" then
        local path = vim.fn.fnamemodify(value, ":p")
        if vim.fn.isdirectory(path) == 0 then
          vim.notify("Choose an existing project directory", vim.log.levels.ERROR)
          return
        end
        local location, err = local_command({ "context", "--project", path })
        if not location then
          vim.notify(err, vim.log.levels.ERROR)
          return
        end
        options.project, destination, previous = location.project, nil, nil
        header()
      end
    end)
  end,
}) do
  vim.keymap.set({ "n", "i" }, key, action, { buffer = body })
end
vim.keymap.set("n", "q", function()
  vim.cmd("qa!")
end, { buffer = body, desc = "Cancel capture" })
vim.api.nvim_create_autocmd("QuitPre", {
  callback = function()
    vim.cmd("qa!")
  end,
  once = true,
})
vim.cmd("startinsert")

-- This editor process exists only for the capture. Keep its action hints
-- visible when a user's statusline plugin finishes loading after startup.
local function chrome()
  local ok, lualine = pcall(require, "lualine")
  if ok and type(lualine.hide) == "function" then
    lualine.hide({ place = { "statusline", "winbar" } })
  end
  vim.o.laststatus = 2
  header()
  if preview_win and vim.api.nvim_win_is_valid(preview_win) then
    vim.wo[preview_win].winbar = " Captured text"
    vim.wo[preview_win].statusline = " Clipboard snapshot"
  end
end
vim.api.nvim_create_autocmd("User", { pattern = "VeryLazy", once = true, callback = chrome })
vim.api.nvim_create_autocmd("VimEnter", {
  once = true,
  callback = function()
    vim.schedule(chrome)
  end,
})
chrome()
