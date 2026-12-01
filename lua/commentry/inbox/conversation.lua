local Reply = require("commentry.inbox.reply")
local M = {}
local ns = vim.api.nvim_create_namespace("commentry.inbox.conversation")
local generated_highlights = {}

M.delivery_status = {
  queued = { "Queued", "Accent", "Queued for delivery" },
  sent = { "Sent", "Accent", "Sent to agent. Press s to resend or overwrite." },
  working = { "Working", "Accent", "Acknowledged by agent / Working" },
}

local function highlight(name)
  return vim.api.nvim_get_hl(0, { name = name, link = false })
end

-- Derive chrome from the active theme, while retaining explicit user overrides.
function M.highlights()
  local normal, menu = highlight("Normal"), highlight("Pmenu")
  local background = menu.bg or highlight("CursorLine").bg or highlight("NormalFloat").bg or normal.bg
  local foreground = normal.fg or menu.fg
  local groups = {
    MessageHeader = { fg = foreground, bg = background, bold = true, italic = false },
    MessageHuman = {
      fg = highlight("CommentryInboxHuman").fg or foreground,
      bg = background,
      bold = true,
      italic = false,
    },
    MessageAgent = {
      fg = highlight("DiagnosticInfo").fg or highlight("CommentryInboxAgent").fg or foreground,
      bg = background,
      bold = true,
      italic = false,
    },
    MessageTime = { fg = foreground, bg = background, bold = false, italic = false },
    MessageFoldText = { fg = foreground, bg = highlight("Folded").bg or normal.bg, bold = false, italic = false },
  }
  for suffix, value in pairs(groups) do
    -- Folded may be italic in the theme. Replace its attributes for our chunks.
    value.nocombine = true
    local name = "CommentryInbox" .. suffix
    local current = vim.api.nvim_get_hl(0, { name = name, link = true })
    if next(current) == nil or vim.deep_equal(current, generated_highlights[name]) then
      vim.api.nvim_set_hl(0, name, value)
      generated_highlights[name] = vim.api.nvim_get_hl(0, { name = name, link = true })
    end
  end
end

local function header_parts(message, line)
  return vim.fn.toupper(line:sub(1, message.label_length)), vim.trim(line:sub(message.label_length + 1))
end

-- Remember departures from the automatic fold policy, rather than every fold
-- state. A previous latest message can then fold when a newer reply arrives.
function M.remember(view)
  local presentation = view.message_presentation
  if not presentation or not vim.api.nvim_win_is_valid(view.thread_win) then
    return
  end
  view.message_folds = view.message_folds or {}
  local choices = view.message_folds[presentation.thread_id] or {}
  vim.api.nvim_win_call(view.thread_win, function()
    for _, message in ipairs(presentation.messages) do
      local closed = vim.fn.foldclosed(message.first) == message.first
      if closed ~= message.default_closed then
        choices[message.id] = closed
      else
        choices[message.id] = nil
      end
    end
  end)
  view.message_folds[presentation.thread_id] = choices
end

function M.decorate(view, presentation)
  local buf = view.thread_buf
  vim.api.nvim_buf_clear_namespace(buf, ns, 0, -1)
  if not presentation then
    return
  end
  local count = vim.api.nvim_buf_line_count(buf)
  local function mark(row, group, opts)
    if row < count then
      vim.api.nvim_buf_set_extmark(
        buf,
        ns,
        row,
        0,
        vim.tbl_extend("force", {
          end_row = row + 1,
          hl_group = "CommentryInbox" .. group,
          priority = 100,
        }, opts or {})
      )
    end
  end
  mark(0, "Title")
  mark(1, presentation.status_group)
  mark(presentation.reply_row, "Accent")
  for _, row in ipairs(presentation.headings) do
    mark(row, "Title")
  end
  local width = vim.api.nvim_win_get_width(view.thread_win)
  local spacious = vim.api.nvim_win_get_height(view.thread_win) >= 22
  local closed = vim.api.nvim_win_call(view.thread_win, function()
    local folds = {}
    for _, message in ipairs(presentation.messages) do
      folds[message.first] = vim.fn.foldclosed(message.first) == message.first
    end
    return folds
  end)
  for index, message in ipairs(presentation.messages) do
    local row = message.first - 1
    if row < count and not closed[message.first] then
      local previous = presentation.messages[index - 1]
      if previous and closed[previous.first] then
        -- Separate a compact folded run from the next expanded message.
        -- Keep this visual only so saved history and reply boundaries do not move.
        vim.api.nvim_buf_set_extmark(buf, ns, row, 0, {
          virt_lines = { { { string.rep(" ", width), "Normal" } } },
          virt_lines_above = true,
        })
      end
      local line = vim.api.nvim_buf_get_lines(buf, row, row + 1, false)[1]
      local label, time = header_parts(message, line)
      local role = message.human and "CommentryInboxMessageHuman" or "CommentryInboxMessageAgent"
      local heading = "  " .. label .. "  "
      local padding = string.rep(" ", math.max(0, width - vim.fn.strdisplaywidth(heading .. time)))
      vim.api.nvim_buf_set_extmark(buf, ns, row, 0, {
        line_hl_group = "CommentryInboxMessageHeader",
        virt_text = {
          { heading, role },
          { time, "CommentryInboxMessageTime" },
          { padding, "CommentryInboxMessageHeader" },
        },
        virt_text_pos = "overlay",
        hl_mode = "replace",
        priority = 120,
      })
      if spacious and message.first < count then
        -- Anchor padding inside the body so it disappears with a closed fold.
        vim.api.nvim_buf_set_extmark(buf, ns, message.first, 0, {
          virt_lines = { { { string.rep(" ", width), "CommentryInboxMessageHeader" } } },
          virt_lines_above = true,
        })
      end
    end
  end
end

function M.apply(view, presentation)
  if vim.api.nvim_win_is_valid(view.thread_win) then
    vim.api.nvim_win_call(view.thread_win, function()
      vim.wo.foldmethod, vim.wo.foldenable, vim.wo.foldcolumn = "manual", true, "0"
      vim.wo.foldminlines = 0
      vim.wo.foldtext = "get(b:commentry_message_summaries, string(v:foldstart), getline(v:foldstart))"
      vim.cmd("normal! zE")
      local summaries = {}
      local choices = presentation and view.message_folds and view.message_folds[presentation.thread_id] or {}
      for _, message in ipairs(presentation and presentation.messages or {}) do
        local label, time = header_parts(message, message.header)
        summaries[tostring(message.first)] = {
          { " + ", "CommentryInboxMessageFoldText" },
          { " " .. label .. " ", message.human and "CommentryInboxMessageHuman" or "CommentryInboxMessageAgent" },
          { " " .. time .. " / " .. message.summary, "CommentryInboxMessageFoldText" },
        }
        if message.last > message.first then
          vim.cmd(message.first .. "," .. message.last .. "fold")
          local closed = choices[message.id]
          if closed == nil then
            closed = message.default_closed
          end
          if not closed then
            vim.cmd(message.first .. "foldopen")
          end
        end
      end
      vim.b[view.thread_buf].commentry_message_summaries = summaries
    end)
  end
  view.message_presentation = presentation
  M.decorate(view, presentation)
end

local function is_human(message)
  if message.human ~= nil then
    return message.human
  end
  return message.author == "You"
end

local function message_time(at)
  if not at then
    return ""
  end
  local time = at:match("T(%d%d:%d%d)") or at
  if at:sub(1, 10) ~= os.date("!%Y-%m-%d") then
    time = at:sub(1, 10) .. " " .. time
  end
  return "  " .. time
end

function M.render(view, thread, write_buf)
  M.remember(view)
  if view.reply and view.reply.id == thread.id and vim.bo[view.thread_buf].modified then
    M.decorate(view, view.reply.presentation)
    return
  end
  local previous, known = view.message_presentation, {}
  if previous and previous.thread_id == thread.id then
    for _, message in ipairs(previous.messages) do
      known[message.id] = true
    end
  end
  local status = thread.draft and "Draft" or thread.resolved and "Resolved" or "Open"
  if view.outdated[thread.id] then
    status = status .. " / Outdated"
  end
  local rows =
    { thread.title, status .. " / " .. (thread.unread and "Unread / " or "") .. #thread.messages .. " messages", "" }
  local state = type(thread.delivery) == "table" and thread.delivery.state or thread.delivery
  local delivery = M.delivery_status[state]
  if delivery then
    vim.list_extend(rows, { delivery[3], "" })
  end
  local messages, latest = {}, {}
  for index, message in ipairs(thread.messages) do
    latest[is_human(message) and "human" or "agent"] = index
  end
  for index, message in ipairs(thread.messages) do
    local header, human = message.author .. message_time(message.at), is_human(message)
    local first = #rows + 1
    rows[first] = header
    vim.list_extend(rows, vim.split(message.body, "\n", { plain = true }))
    messages[#messages + 1] = {
      id = message.id or tostring(index) .. ":" .. message.author,
      first = first,
      last = #rows + 1,
      header = header,
      label_length = #message.author,
      human = human,
      default_closed = index ~= latest[human and "human" or "agent"],
      summary = vim.fn.strcharpart(vim.trim(message.body:gsub("%s+", " ")), 0, 160),
    }
    rows[#rows + 1] = ""
  end
  local presentation = {
    thread_id = thread.id,
    messages = messages,
    headings = {},
    status_group = view.outdated[thread.id] and "Warning" or "Muted",
    reply_row = #rows,
  }
  local dirty
  rows, dirty = Reply.prepare(view, thread, rows)
  if not dirty then
    view.reply.presentation = presentation
  end
  write_buf(view.thread_buf, rows, "markdown")
  vim.bo[view.thread_buf].modifiable = not thread.draft
  vim.bo[view.thread_buf].modified = dirty
  M.apply(view, view.reply.presentation)
  if previous and previous.thread_id == thread.id and not dirty then
    for _, message in ipairs(presentation.messages) do
      if not known[message.id] and not message.human then
        require("commentry.inbox.animate").flash(view.thread_buf, message.first + 1, message.last - 1)
      end
    end
  end
end

return M
