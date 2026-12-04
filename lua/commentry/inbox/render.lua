local Conversation = require("commentry.inbox.conversation")
local M = {}
local ns = vim.api.nvim_create_namespace("commentry.inbox.ui")

local highlight_links = {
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
}

function M.highlights()
  for name, target in pairs(highlight_links) do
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

function M.status(thread, outdated)
  if thread.draft then
    return "Draft", "Accent"
  end
  if thread.unsent then
    return "Unsent", "Accent"
  end
  local state = type(thread.delivery) == "table" and thread.delivery.state or thread.delivery
  local delivery = Conversation.delivery_status[state]
  if delivery then
    return delivery[1], delivery[2]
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
  vim.api.nvim_buf_set_extmark(
    buf,
    ns,
    row,
    0,
    vim.tbl_extend("force", { end_row = row + 1, hl_group = "CommentryInbox" .. group }, opts or {})
  )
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
  view.selection_mark = nil
  for index, thread in ipairs(view.threads) do
    local status, group = M.status(thread, view.outdated[thread.id])
    local source = thread.source
    local location = source and source.kind == "file" and vim.fs.basename(source.path) .. ":" .. source.first
      or source and source.origin ~= "general" and "Text"
      or thread.global and "Global"
      or thread.unassigned and "Unassigned"
      or "Project"
    if (view.scope_mode == "all" or not view.project) and thread.project then
      location = vim.fs.basename(thread.project) .. " / " .. location
    end
    local tags_suffix = type(thread.tags) == "table" and #thread.tags > 0 and ("  #" .. table.concat(thread.tags, " #"))
      or ""
    local label = M.clip(status, width)
    local remaining = width - vim.fn.strdisplaywidth(label) - 3
    local metadata = { { "   " .. label, "CommentryInbox" .. group } }
    if remaining > 3 then
      metadata[#metadata + 1] = { " / " .. M.clip(location .. tags_suffix, remaining), "CommentryInboxMuted" }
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

local function source_syntax(buf, sections)
  vim.api.nvim_buf_call(buf, function()
    vim.cmd("syntax clear")
    local included = {}
    for index, section in ipairs(sections) do
      local ft = section.comparison.filetype
      if ft ~= "text" and ft ~= "diff" and ft:match("^[%w_]+$") then
        local cluster = "CommentrySource_" .. ft
        if included[ft] == nil then
          vim.b.current_syntax = nil
          included[ft] = pcall(vim.cmd, "syntax include @" .. cluster .. " syntax/" .. ft .. ".vim")
        end
        if included[ft] and section.last >= section.first + 3 then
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

local function format_source_rows(sections)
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
        local o, oc, n, nc = line:match("^@@ %-(%d+),?(%d*) %+(%d+),?(%d*) @@")
        if o then
          old = tonumber(o) + (comparison.first or 1) - 1
          new = tonumber(n) + (comparison.current_first or 1) - 1
          line = ("@@ -%d%s +%d%s @@"):format(old, oc ~= "" and "," .. oc or "", new, nc ~= "" and "," .. nc or "")
          marks[#marks + 1] = { row, "Hunk" }
        elseif line:sub(1, 1) == "+" then
          numbers[#numbers + 1], new = { row, ("     %4d "):format(new) }, new + 1
          marks[#marks + 1] = { row, "Added" }
        elseif line:sub(1, 1) == "-" then
          numbers[#numbers + 1], old = { row, ("%4d      "):format(old) }, old + 1
          marks[#marks + 1] = { row, "Removed" }
        elseif line:sub(1, 1) == " " then
          numbers[#numbers + 1], old, new = { row, ("%4d %4d "):format(old, new) }, old + 1, new + 1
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
  return rows, marks, numbers
end

local function apply_source_folds(view, thread, sections, same)
  if not (view.source_win and vim.api.nvim_win_is_valid(view.source_win)) then
    return
  end
  vim.api.nvim_win_call(view.source_win, function()
    vim.wo.foldmethod, vim.wo.foldenable, vim.wo.foldcolumn = "manual", true, "1"
    vim.wo.foldtext = "getline(v:foldstart) . '  [' . (v:foldend - v:foldstart) . ' lines]'"
    vim.cmd("normal! zE")
    local folds = view.source_folds and view.source_folds[thread.id] or {}
    for _, section in ipairs(sections) do
      if section.last > section.first then
        vim.cmd(section.first .. "," .. section.last .. "fold")
        local closed = folds[section.id]
        if not (closed == nil and section.collapsed or closed) then
          vim.cmd(section.first .. "foldopen")
        end
      end
    end
    if not same then
      vim.api.nvim_win_set_cursor(0, { 1, 0 })
    end
  end)
end

function M.source(view, thread, sections)
  M.remember_source(view)
  local same = view.source_thread == thread.id
  local rows, marks, numbers = format_source_rows(sections)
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
  apply_source_folds(view, thread, sections, same)
  view.source_sections, view.source_thread, view.source_fold_win = sections, thread.id, view.source_win
end

function M.decorate_conversation(view)
  Conversation.decorate(view, view.reply and view.reply.presentation)
end

function M.clear_conversation(view)
  Conversation.remember(view)
  Conversation.apply(view, nil)
end

function M.conversation(view, thread)
  Conversation.render(view, thread, M.write)
end

return M
