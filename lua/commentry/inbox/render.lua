local M = {}
local Conversation = require("commentry.inbox.conversation")
local Reply = require("commentry.inbox.reply")
local ns = vim.api.nvim_create_namespace("commentry.inbox.ui")

function M.highlights()
  for name, target in pairs({
    Title = "Title",
    Muted = "Comment",
    Accent = "Special",
    Human = "Special",
    Agent = "Identifier",
    Selection = "Visual",
    Active = "PmenuSel",
    Unread = "Special",
    Border = "FloatBorder",
    Success = "DiagnosticOk",
    Warning = "DiagnosticWarn",
    Added = "DiffAdd",
    Removed = "DiffDelete",
    Hunk = "DiffChange",
  }) do
    vim.api.nvim_set_hl(0, "CommentryInbox" .. name, { default = true, link = target })
  end
  Conversation.highlights()
end

function M.clip(text, width)
  if vim.fn.strdisplaywidth(text) <= width then
    return text
  end
  local out = ""
  for char in text:gmatch("[%z\1-\127\194-\244][\128-\191]*") do
    if vim.fn.strdisplaywidth(out .. char) > math.max(0, width - 3) then
      break
    end
    out = out .. char
  end
  return width < 3 and string.rep(".", math.max(0, width)) or out .. "..."
end

-- Queue snapshots contain the message IDs that were submitted together.
local function has_unsent_reply(thread)
  if thread.resolved then
    return false
  end
  local latest
  for _, message in ipairs(thread.messages or {}) do
    if message.author == "You" then
      latest = message.id
    end
  end
  if not latest then
    return false
  end
  for _, request in ipairs(thread.queue) do
    if request.status ~= "cancelled" then
      local encoded = (request.message or ""):match("\n({.*})$")
      local ok, payload = pcall(vim.json.decode, encoded or "")
      if ok and type(payload) == "table" and type(payload.messages) == "table" then
        for _, message in ipairs(payload.messages) do
          if message.id == latest then
            return false
          end
        end
      end
    end
  end
  return true
end

local delivery_status = {
  queued = { "Queued", "Accent", "Queued for delivery" },
  not_fetched = { "Not fetched", "Accent", "Agent has not acknowledged receipt. Use gn to inspect delivery options." },
  awaiting_answer = { "Awaiting answer", "Accent", "Fetched by agent / Awaiting answer" },
  needs_attention = {
    "Needs attention",
    "Warning",
    "Agent delivery expired. Inspect the existing agent before trying again.",
  },
}

function M.status(thread, outdated)
  if thread.workspace then
    if thread.delivery == "needs_attention" then
      return "Needs attention", "Warning"
    end
    if thread.pending then
      return "Draft", "Accent"
    end
    if thread.unsent then
      return "Unsent", "Accent"
    end
    local delivery = delivery_status[thread.delivery]
    if delivery then
      return delivery[1], delivery[2]
    end
  end
  for _, item in ipairs(thread.queue or {}) do
    if item.status == "failed" then
      return "Failed", "Warning"
    end
  end
  if thread.pending then
    return "Draft", "Accent"
  end
  if thread.queue and has_unsent_reply(thread) then
    return "Unsent", "Accent"
  end
  for _, item in ipairs(thread.queue or {}) do
    if item.status == "pending" then
      return "Queued", "Accent"
    elseif item.status == "claimed" then
      return item.acknowledged_at and "Awaiting answer" or "Not fetched", "Accent"
    end
  end
  if outdated then
    return "Outdated", "Warning"
  end
  return thread.resolved and "Resolved" or "Open", thread.resolved and "Success" or "Muted"
end

function M.write(buf, contents, filetype)
  require("commentry.inbox.animate").clear(buf)
  vim.bo[buf].modifiable = true
  vim.api.nvim_buf_clear_namespace(buf, ns, 0, -1)
  vim.api.nvim_buf_set_lines(buf, 0, -1, false, #contents > 0 and contents or { "" })
  vim.bo[buf].filetype = filetype
  vim.bo[buf].modifiable = false
end

function M.mark(buf, row, group, opts)
  local mark = vim.tbl_extend("force", { end_row = row + 1, hl_group = "CommentryInbox" .. group }, opts or {})
  vim.api.nvim_buf_set_extmark(buf, ns, row, 0, mark)
end

function M.list(view)
  local width = math.max(1, vim.api.nvim_win_get_width(view.list_win) - 3)
  local rows = {}
  for _, thread in ipairs(view.threads) do
    rows[#rows + 1] = (thread.unread and " * " or "   ") .. M.clip(thread.title, width)
  end
  M.write(
    view.list_buf,
    #rows > 0 and rows
      or view.loading and { "", "  Loading conversations..." }
      or { "", "  No conversations", "", "  n  New thread", "  f  Change filter" },
    "text"
  )
  -- Buffer replacement clears the namespace, including the previous selection.
  view.selection_mark = nil
  for index, thread in ipairs(view.threads) do
    local status, group = M.status(thread, view.outdated[thread.id])
    local source = thread.source
    local location = source and source.kind == "file" and vim.fs.basename(source.path) .. ":" .. source.first
      or source and source.origin ~= "general" and "Text"
      or "Project"
    if not view.project then
      location = vim.fs.basename(thread.project) .. " / " .. location
    end
    local label = M.clip(status, width)
    local remaining = width - vim.fn.strdisplaywidth(label) - 3
    local metadata = { { "   " .. label, "CommentryInbox" .. group } }
    if remaining > 3 then
      metadata[#metadata + 1] = { " / " .. M.clip(location, remaining), "CommentryInboxMuted" }
    end
    if thread.unread then
      M.mark(view.list_buf, index - 1, "Unread")
    end
    vim.api.nvim_buf_set_extmark(view.list_buf, ns, index - 1, 0, {
      virt_lines = { metadata, { { "", "CommentryInboxMuted" } } },
    })
  end
end

function M.selection(view, row)
  if view.selection_mark then
    pcall(vim.api.nvim_buf_del_extmark, view.list_buf, ns, view.selection_mark)
  end
  view.selection_mark = vim.api.nvim_buf_set_extmark(view.list_buf, ns, row - 1, 0, {
    line_hl_group = "CommentryInboxActive",
    virt_text = { { ">", "CommentryInboxAccent" } },
    virt_text_pos = "overlay",
    priority = 150,
  })
end

function M.remember_source(view)
  if
    not view.source_sections
    or not view.source_win
    or view.source_fold_win ~= view.source_win
    or not vim.api.nvim_win_is_valid(view.source_win)
  then
    return
  end
  view.source_folds = view.source_folds or {}
  local folds = view.source_folds[view.source_thread] or {}
  vim.api.nvim_win_call(view.source_win, function()
    for _, section in ipairs(view.source_sections) do
      folds[section.id] = vim.fn.foldclosed(section.first) == section.first
    end
  end)
  view.source_folds[view.source_thread] = folds
end

function M.source_section(view, row)
  for _, section in ipairs(view.source_sections or {}) do
    if row >= section.first and row <= section.last then
      return section
    end
  end
end

-- Separate file snippets can have different languages. Native syntax regions
-- preserve their highlighting without making section headings part of a file.
local function source_syntax(buf, sections)
  vim.api.nvim_buf_call(buf, function()
    vim.cmd("syntax clear")
    local included = {}
    for index, section in ipairs(sections) do
      local filetype = section.comparison.filetype
      if filetype ~= "text" and filetype ~= "diff" and filetype:match("^[%w_]+$") then
        local cluster = "CommentrySource_" .. filetype
        if included[filetype] == nil then
          vim.b.current_syntax = nil
          included[filetype] = pcall(vim.cmd, "syntax include @" .. cluster .. " syntax/" .. filetype .. ".vim")
        end
        if included[filetype] and section.last >= section.first + 3 then
          vim.cmd(
            ("syntax region CommentrySource%d start=/\\%%%dl/ end=/\\%%%dl/ keepend contains=@%s"):format(
              index,
              section.first + 3,
              section.last + 1,
              cluster
            )
          )
        end
      end
    end
    vim.b.current_syntax = "commentry_inbox_source"
  end)
end

function M.source(view, thread, sections)
  M.remember_source(view)
  local same = view.source_thread == thread.id
  local changed_primary = same and view.source_primary ~= (sections[1] and sections[1].id)
  local rows, marks, numbers = {}, {}, {}
  for _, section in ipairs(sections) do
    local comparison, source = section.comparison, section.source
    section.first = #rows + 1
    marks[#marks + 1] = { #rows, "Title" }
    rows[#rows + 1] = section.title
    marks[#marks + 1] = { #rows, comparison.unavailable and "Warning" or "Muted" }
    rows[#rows + 1] = section.detail
    rows[#rows + 1] = ""
    local old, new = comparison.first or 1, comparison.current_first or 1
    for _, line in ipairs(comparison.lines) do
      local row = #rows
      if comparison.filetype == "diff" then
        local old_start, old_count, new_start, new_count = line:match("^@@ %-(%d+),?(%d*) %+(%d+),?(%d*) @@")
        if old_start then
          old = tonumber(old_start) + (comparison.first or 1) - 1
          new = tonumber(new_start) + (comparison.current_first or 1) - 1
          line = ("@@ -%d%s +%d%s @@"):format(
            old,
            old_count ~= "" and "," .. old_count or "",
            new,
            new_count ~= "" and "," .. new_count or ""
          )
          marks[#marks + 1] = { row, "Hunk" }
        elseif line:sub(1, 1) == "+" then
          numbers[#numbers + 1] = { row, ("     %4d "):format(new) }
          new = new + 1
          marks[#marks + 1] = { row, "Added" }
        elseif line:sub(1, 1) == "-" then
          numbers[#numbers + 1] = { row, ("%4d      "):format(old) }
          old = old + 1
          marks[#marks + 1] = { row, "Removed" }
        elseif line:sub(1, 1) == " " then
          numbers[#numbers + 1] = { row, ("%4d %4d "):format(old, new) }
          old, new = old + 1, new + 1
        end
      elseif source and source.kind == "file" then
        numbers[#numbers + 1] = { row, ("%4d  "):format(old) }
        if old >= source.first and old <= source.last then
          marks[#marks + 1] = { row, "Selection" }
        end
        old = old + 1
      end
      rows[#rows + 1] = line
    end
    section.last = #rows
    rows[#rows + 1] = ""
  end
  M.write(view.source_buf, rows, "text")
  source_syntax(view.source_buf, sections)
  for _, mark in ipairs(marks) do
    M.mark(view.source_buf, mark[1], mark[2])
    vim.api.nvim_buf_set_extmark(view.source_buf, ns, mark[1], 0, { line_hl_group = "CommentryInbox" .. mark[2] })
  end
  for _, number in ipairs(numbers) do
    vim.api.nvim_buf_set_extmark(view.source_buf, ns, number[1], 0, {
      virt_text = { { number[2], "CommentryInboxMuted" } },
      virt_text_pos = "inline",
    })
  end
  if view.source_win and vim.api.nvim_win_is_valid(view.source_win) then
    vim.api.nvim_win_call(view.source_win, function()
      vim.wo.foldmethod, vim.wo.foldenable, vim.wo.foldcolumn = "manual", true, "1"
      vim.wo.foldtext = "getline(v:foldstart) . '  [' . (v:foldend - v:foldstart) . ' lines]'"
      vim.cmd("normal! zE")
      local folds = view.source_folds and view.source_folds[thread.id] or {}
      for _, section in ipairs(sections) do
        if section.last > section.first then
          vim.cmd(section.first .. "," .. section.last .. "fold")
          local closed = folds[section.id]
          if changed_primary then
            if section == sections[1] then
              closed = false
            elseif section.id == view.source_primary then
              closed = true
            end
          end
          if closed == nil then
            closed = section.collapsed
          end
          if not closed then
            vim.cmd(section.first .. "foldopen")
          end
        end
      end
      if not same then
        vim.api.nvim_win_set_cursor(0, { 1, 0 })
      end
    end)
  end
  view.source_sections, view.source_thread = sections, thread.id
  view.source_primary = sections[1] and sections[1].id
  view.source_fold_win = view.source_win
end

function M.decorate_conversation(view)
  Conversation.decorate(view, view.reply and view.reply.presentation)
end

function M.clear_conversation(view)
  Conversation.remember(view)
  Conversation.apply(view, nil)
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

function M.conversation(view, thread)
  Conversation.remember(view)
  if view.reply and view.reply.id == thread.id and vim.bo[view.thread_buf].modified then
    -- Resize message chrome without replacing frozen history or reply text.
    Conversation.decorate(view, view.reply.presentation)
    return
  end
  local previous = view.message_presentation
  local known = {}
  if previous and previous.thread_id == thread.id then
    for _, message in ipairs(previous.messages) do
      known[message.id] = true
    end
  end
  local status = thread.pending and "Pending review" or thread.resolved and "Resolved" or "Open"
  if view.outdated[thread.id] then
    status = status .. " / Outdated"
  end
  local rows =
    { thread.title, status .. " / " .. (thread.unread and "Unread / " or "") .. #thread.messages .. " messages", "" }
  if thread.inbox then
    vim.list_extend(rows, { "Inbox: " .. thread.inbox, "Project: " .. thread.project, "" })
  end
  local delivery = delivery_status[thread.delivery]
  if delivery then
    vim.list_extend(rows, { delivery[3], "" })
  end
  for _, item in ipairs(thread.queue or {}) do
    if item.status == "claimed" then
      vim.list_extend(rows, {
        item.acknowledged_at and "Fetched by agent / Awaiting answer"
          or "Submitted / Agent has not acknowledged receipt",
        "Press gn to notify again or explicitly hand off.",
        "",
      })
    end
    if item.status == "failed" then
      vim.list_extend(rows, vim.split("Request failed: " .. (item.error or "Delivery failed"), "\n", { plain = true }))
      vim.list_extend(rows, { "Inspect partial work, then press t to retry.", "" })
    end
  end
  local review = thread.review
  local headings = {}
  if review then
    headings[#headings + 1] = #rows
    rows[#rows + 1] = "Current review / " .. review.author
    vim.list_extend(rows, vim.split(review.summary, "\n", { plain = true }))
    headings[#headings + 1] = #rows + 1
    vim.list_extend(rows, { "", "Discussion", "" })
  end
  local messages, latest = {}, {}
  for index, message in ipairs(thread.messages) do
    latest[is_human(message) and "human" or "agent"] = index
  end
  for index, message in ipairs(thread.messages) do
    local label = (review and index == 1 and message.author == review.author and "Original finding / " or "")
      .. message.author
    local header = label .. message_time(message.at)
    local human = is_human(message)
    local first = #rows + 1
    rows[first] = header
    vim.list_extend(rows, vim.split(message.body, "\n", { plain = true }))
    messages[#messages + 1] = {
      id = message.id or tostring(index) .. ":" .. message.author,
      first = first,
      last = #rows + 1,
      header = header,
      label_length = #label,
      human = human,
      default_closed = index ~= latest[human and "human" or "agent"],
      summary = vim.fn.strcharpart(vim.trim(message.body:gsub("%s+", " ")), 0, 160),
    }
    rows[#rows + 1] = ""
  end
  local presentation = {
    thread_id = thread.id,
    messages = messages,
    headings = headings,
    status_group = view.outdated[thread.id] and "Warning" or "Muted",
    reply_row = #rows,
  }
  local dirty
  rows, dirty = Reply.prepare(view, thread, rows)
  if not dirty then
    view.reply.presentation = presentation
  end
  M.write(view.thread_buf, rows, "markdown")
  vim.bo[view.thread_buf].modifiable = not thread.pending
  vim.bo[view.thread_buf].modified = dirty
  -- A restored draft carries the presentation for its frozen history, not the
  -- newer messages that may have arrived while another thread was selected.
  Conversation.apply(view, view.reply.presentation)
  if previous and previous.thread_id == thread.id and not dirty then
    for _, message in ipairs(presentation.messages) do
      if not known[message.id] and not message.human then
        require("commentry.inbox.animate").flash(view.thread_buf, message.first + 1, message.last - 1)
      end
    end
  end
end

return M
