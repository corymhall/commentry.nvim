-- Inbox window layout, view lifecycle, details popup, and async composer.
local Render = require("commentry.inbox.render")
local Reply = require("commentry.inbox.reply")
local UI = require("commentry.inbox.ui")
local Util = require("commentry.util")
local M = {}

function M.scratch(name)
  local buf = vim.api.nvim_create_buf(false, true)
  vim.api.nvim_buf_set_name(buf, name)
  vim.bo[buf].bufhidden = "wipe"
  vim.bo[buf].swapfile = false
  return buf
end

function M.window(buf)
  vim.api.nvim_win_set_buf(0, buf)
  vim.wo.number, vim.wo.relativenumber = false, false
  vim.wo.list = false
  vim.wo.signcolumn = "no"
  vim.wo.wrap = true
  vim.wo.linebreak = true
  vim.wo.breakindent = true
  vim.wo.cursorline = false
  vim.wo.fillchars = "eob: ,fold: "
  vim.wo.statusline = "%#CommentryInboxMuted#%=%l / %L "
  return vim.api.nvim_get_current_win()
end

function M.selected(view)
  if not view or not vim.api.nvim_win_is_valid(view.list_win) then
    return nil
  end
  return view.threads[vim.api.nvim_win_get_cursor(view.list_win)[1]]
end

function M.close(view, on_closed)
  Reply.remember(view)
  view.reply = nil
  if vim.api.nvim_buf_is_valid(view.thread_buf) then
    vim.bo[view.thread_buf].modified = false
  end
  view.closed = true
  if view.group then
    pcall(vim.api.nvim_del_augroup_by_id, view.group)
    view.group = nil
  end
  if on_closed then
    on_closed(view)
  end
  if vim.api.nvim_tabpage_is_valid(view.tab) then
    if #vim.api.nvim_list_tabpages() == 1 then
      vim.cmd.tabnew()
    end
    vim.cmd("tabclose " .. vim.api.nvim_tabpage_get_number(view.tab))
  end
  if vim.api.nvim_buf_is_valid(view.source_buf) then
    vim.api.nvim_buf_delete(view.source_buf, { force = true })
  end
end

function M.apply(view, has_source)
  if view.closed or vim.api.nvim_get_current_tabpage() ~= view.tab then
    return
  end
  if has_source == nil then
    has_source = view.has_source or false
  end
  local wide = vim.o.columns >= 140
  local focus = vim.api.nvim_get_current_win()
  local focus_source = focus == view.source_win
  local focus_list = focus == view.list_win
  local rebuild_source = view.has_source ~= has_source or view.wide ~= wide
  local resized = view.columns ~= vim.o.columns or view.lines ~= vim.o.lines
  if not rebuild_source and (view.zoomed or not resized) then
    return
  end
  view.reflowing = true
  if rebuild_source then
    view.zoomed = false
    Render.remember_source(view)
    if vim.api.nvim_win_is_valid(view.source_win or -1) then
      vim.api.nvim_win_close(view.source_win, true)
    end
    view.source_win = -1
  end
  if not vim.api.nvim_win_is_valid(view.thread_win or -1) then
    vim.api.nvim_set_current_win(view.list_win)
    vim.cmd("rightbelow vsplit")
    view.thread_win = M.window(view.thread_buf)
  end
  if has_source and not vim.api.nvim_win_is_valid(view.source_win) then
    vim.api.nvim_set_current_win(view.thread_win)
    vim.cmd(wide and "rightbelow vsplit" or "rightbelow split")
    view.source_win = M.window(view.source_buf)
  end
  local list_width = math.min(48, math.max(24, math.floor(vim.o.columns * 0.22)))
  vim.api.nvim_win_set_width(view.list_win, list_width)
  if has_source then
    if wide then
      vim.api.nvim_win_set_width(view.source_win, math.floor((vim.o.columns - list_width - 2) * 0.5))
    else
      vim.api.nvim_win_set_height(view.source_win, math.max(3, math.floor((vim.o.lines - 6) * 0.45)))
    end
  end
  view.wide, view.has_source = wide, has_source
  view.columns, view.lines = vim.o.columns, vim.o.lines
  UI.headers(view)
  local target = focus_source and has_source and view.source_win or focus_list and view.list_win or view.thread_win
  vim.api.nvim_set_current_win(target)
  view.reflowing = false
end

function M.zoom(view, on_redraw)
  if view.zoomed then
    vim.cmd(view.zoom_restore)
    view.zoomed = false
    M.apply(view)
  else
    view.zoom_restore = vim.fn.winrestcmd()
    view.zoomed = true
    vim.cmd("wincmd |")
    vim.cmd("wincmd _")
  end
  if on_redraw then
    on_redraw()
  end
end

function M.details(rows)
  local popup = UI.popup({ title = "Commentry", height = #rows, footer = "q / Esc close" })
  if not popup then
    return
  end
  Render.write(popup.bufnr, rows, "text")
  Render.mark(popup.bufnr, 0, "Title")
  for _, key in ipairs({ "q", "<Esc>" }) do
    popup:map("n", key, function()
      popup:unmount()
    end, { desc = "Close inbox details" })
  end
end

-- Async composer: save(body, finish) calls finish(result) once persisted.
function M.compose(title, initial, save, dispatch, opts)
  local footer = (opts and opts.footer)
    or (dispatch and "Ctrl-s save / Ctrl-d send / Esc cancel" or "Ctrl-s save / Esc cancel")
  local popup = UI.popup({
    title = title,
    width = math.min(100, math.max(60, math.floor(vim.o.columns * 0.6))),
    height = math.max(6, math.floor(vim.o.lines * 0.35)),
    filetype = "markdown",
    footer = footer,
  })
  if not popup then
    return
  end
  local buf, win, submitting = popup.bufnr, popup.winid, false
  vim.api.nvim_buf_set_lines(buf, 0, -1, false, initial or { "" })
  local function submit(send)
    if submitting then
      return
    end
    local body = table.concat(vim.api.nvim_buf_get_lines(buf, 0, -1, false), "\n")
    if not body:find("%S") then
      Util.warn("Write a comment before saving")
      return
    end
    submitting = true
    vim.cmd.stopinsert()
    if vim.api.nvim_buf_is_valid(buf) then
      vim.bo[buf].modifiable = false
    end
    save(body, function(result)
      submitting = false
      if not result then
        if vim.api.nvim_buf_is_valid(buf) then
          vim.bo[buf].modifiable = true
        end
        return
      end
      vim.cmd.stopinsert()
      if vim.api.nvim_win_is_valid(win) then
        popup:unmount()
      end
      if send and dispatch then
        dispatch(result)
      end
    end)
  end
  vim.keymap.set({ "n", "i" }, "<C-s>", function()
    submit(false)
  end, { buffer = buf, desc = "Save inbox message" })
  if dispatch then
    vim.keymap.set({ "n", "i" }, "<C-d>", function()
      submit(true)
    end, { buffer = buf, desc = "Save and send inbox message" })
  end
  for _, binding in ipairs(opts and opts.bindings or {}) do
    vim.keymap.set(binding.modes or { "n", "i" }, binding.key, function()
      if not submitting then
        binding.fn(popup)
      end
    end, { buffer = buf, desc = binding.desc })
  end
  vim.keymap.set("n", "<CR>", function()
    submit(false)
  end, { buffer = buf, desc = "Save inbox message" })
  local function cancel()
    vim.cmd.stopinsert()
    if vim.api.nvim_win_is_valid(win) then
      popup:unmount()
    end
  end
  for _, key in ipairs({ "q", "<Esc>", "<C-c>" }) do
    vim.keymap.set("n", key, cancel, { buffer = buf, desc = "Cancel inbox message" })
  end
  vim.cmd.startinsert()
  return popup
end

function M.save_scroll(view)
  local scroll = {}
  for _, win in ipairs({ view.source_win, view.thread_win }) do
    if vim.api.nvim_win_is_valid(win) then
      scroll[win] = vim.api.nvim_win_call(win, vim.fn.winsaveview)
    end
  end
  return scroll
end

function M.restore_scroll(scroll)
  for win, saved in pairs(scroll) do
    if vim.api.nvim_win_is_valid(win) then
      vim.api.nvim_win_call(win, function()
        vim.fn.winrestview(saved)
      end)
    end
  end
end

function M.render_empty(view)
  view.sync.detail = nil
  Render.remember_source(view)
  view.source_sections, view.source_thread = nil, nil
  Render.clear_conversation(view)
  Reply.remember(view)
  view.reply, view.detail_thread = nil, nil
  M.apply(view, false)
  Render.write(view.thread_buf, UI.empty_rows(view.loading), "markdown")
  Render.mark(view.thread_buf, 1, "Title")
  vim.bo[view.thread_buf].modified = false
end

return M
