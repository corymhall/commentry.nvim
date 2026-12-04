-- Buffer keymaps for an active inbox view.
local Actions = require("commentry.inbox.actions")
local Agent = require("commentry.inbox.agent")
local Layout = require("commentry.inbox.layout")
local Organize = require("commentry.inbox.organize")
local Picker = require("commentry.inbox.picker")
local Render = require("commentry.inbox.render")
local Reply = require("commentry.inbox.reply")
local Sync = require("commentry.inbox.sync")
local UI = require("commentry.inbox.ui")
local Util = require("commentry.util")
local M = {}

local function visual_region()
  local first, last = vim.fn.getpos("v"), vim.fn.getpos(".")
  local lines = vim.fn.getregion(first, last, {
    type = vim.fn.mode(),
    exclusive = vim.o.selection == "exclusive",
  })
  return lines, math.min(first[2], last[2]), math.max(first[2], last[2])
end

local function bind_visual_maps(view)
  vim.keymap.set("x", "r", function()
    local thread = Layout.selected(view)
    if thread and thread.draft then
      return Util.warn("Send the draft comment before quoting into a reply. Use ge to edit it.")
    end
    local lines, low, high = visual_region()
    local labels = {}
    for _, section in ipairs(view.source_sections or {}) do
      if low <= section.last and high >= section.first then
        local src = section.source
        labels[#labels + 1] = src
            and src.path
            and ((section.id == "original" and "Original context / " or "") .. src.path)
          or section.title
      end
    end
    if #labels > 0 then
      table.insert(lines, 1, table.concat(labels, "; "))
    end
    vim.cmd.normal({ args = { "\27" }, bang = true })
    if Layout.selected(view) then
      Reply.focus(view, lines)
    end
  end, { buffer = view.source_buf, desc = "Quote source selection in an inline reply" })

  vim.keymap.set("x", "mc", function()
    local thread = Layout.selected(view)
    if not thread or thread.draft then
      return Util.warn("Send the draft comment before quoting into a reply. Use ge to edit it.")
    end
    local lines = visual_region()
    vim.cmd.normal({ args = { "\27" }, bang = true })
    if view.reply and view.reply.id == thread.id then
      Reply.focus(view, lines)
    end
  end, { buffer = view.thread_buf, desc = "Quote selected conversation text in the reply" })

  vim.keymap.set("x", "mn", function()
    local thread = Layout.selected(view)
    if not thread then
      return
    end
    local lines = visual_region()
    vim.cmd.normal({ args = { "\27" }, bang = true })
    local initial = vim.tbl_map(function(line)
      return "> " .. line
    end, lines)
    vim.list_extend(initial, { "", "" })
    local popup = Actions.new_thread(
      view,
      initial,
      { kind = "text", lines = lines, origin = "thread:" .. thread.id },
      thread.project
    )
    if popup and vim.api.nvim_win_is_valid(popup.winid) then
      vim.api.nvim_win_set_cursor(popup.winid, { #initial, 0 })
    end
  end, { buffer = view.thread_buf, desc = "Start a new thread from selected conversation text" })
end

local function build_mappings(view, on_close)
  local function refresh_delivery()
    if not view.closed then
      Sync.refresh(view)
    end
  end
  local function edit_draft()
    local thread = Layout.selected(view)
    if not thread or not thread.draft then
      return Util.warn("Only draft comments can be edited. Sent conversations use replies.")
    end
    if not Reply.unsaved(view, nil, thread.id) then
      Actions.edit_draft(thread, function()
        Sync.refresh(view, thread.id)
      end)
    end
  end
  local function find_thread()
    Picker.open(view.threads, function(id)
      if not view.closed and vim.api.nvim_win_is_valid(view.list_win) then
        vim.api.nvim_set_current_win(view.list_win)
        Sync.show_threads(view, view.location_threads or {}, id)
      end
    end)
  end
  local function with_thread(fn)
    return function()
      local thread = Layout.selected(view)
      if thread then
        fn(thread)
      end
    end
  end
  local function call_view(fn)
    return function()
      fn(view)
    end
  end
  local function choose(items, prompt, apply)
    return function()
      vim.ui.select(items, { prompt = prompt }, function(choice)
        if choice and vim.api.nvim_tabpage_is_valid(view.tab) then
          apply(choice)
        end
      end)
    end
  end
  local mappings = {
    ["g/"] = { find_thread, "Find inbox conversation" },
    gz = {
      function()
        Layout.zoom(view, function()
          Render.list(view)
          Sync.render_detail(view)
        end)
      end,
      "Maximize or restore inbox panel",
    },
    q = { on_close, "Close inbox" },
    R = {
      function()
        view.pin_id = nil
        Sync.refresh(view)
      end,
      "Refresh inbox",
    },
    r = {
      with_thread(function(thread)
        if thread.draft then
          edit_draft()
        elseif view.reply and view.reply.id == thread.id then
          Reply.focus(view)
        end
      end),
      "Reply or edit draft comment",
    },
    ge = { edit_draft, "Edit draft comment" },
    gd = { call_view(Actions.discard_draft), "Discard draft comment" },
    n = { call_view(Actions.new_thread), "New standalone thread" },
    ["<CR>"] = {
      function()
        vim.api.nvim_set_current_win(view.thread_win)
        Sync.mark_read(view, true)
      end,
      "Open conversation and mark read",
    },
    u = {
      with_thread(function(thread)
        Sync.mark_read(view, thread.unread)
      end),
      "Toggle read or unread",
    },
    f = {
      choose({ "all", "unread", "read", "open", "resolved", "queued" }, "Inbox filter", function(filter)
        view.pin_id, view.filter = nil, filter
        Sync.show_threads(view, view.location_threads or {})
      end),
      "Filter inbox",
    },
    v = { call_view(Organize.switch_scope), "Switch inbox scope" },
    t = { call_view(Organize.filter_tag), "Filter threads by tag" },
    T = { call_view(Organize.edit_tags), "Edit thread tags" },
    M = { call_view(Organize.move_thread), "Move thread to another scope" },
    m = {
      choose({ "queue", "steer" }, "Send mode", function(mode)
        view.delivery_mode = mode
        Sync.refresh(view)
      end),
      "Choose send mode",
    },
    s = {
      with_thread(function(thread)
        if thread.foreign_worktree then
          return Util.warn("Open the thread's worktree to deliver to its selected agent")
        end
        if not Reply.unsaved(view, nil, thread.id) then
          local expected_scope = thread.global and "global" or thread.unassigned and "unassigned" or "worktree"
          Agent.send(
            thread.project or view.project,
            view.sync.scope,
            thread.id,
            view.delivery_mode,
            refresh_delivery,
            expected_scope
          )
        end
      end),
      "Queue, send, or resend selected thread",
    },
    gs = {
      function()
        if not Reply.unsaved(view, view.project) then
          Agent.send(view.project, view.sync.scope, nil, "queue", refresh_delivery)
        end
      end,
      "Send all unsent worktree comments to the agent queue",
    },
    S = {
      function()
        Agent.choose(view.project, view.sync.scope, refresh_delivery)
      end,
      "Attach an existing project agent",
    },
    a = {
      function()
        Agent.controls(view.project, view.sync.scope, refresh_delivery)
      end,
      "Attached agent status and delivery",
    },
    d = {
      with_thread(function(thread)
        Agent.cancel(thread, refresh_delivery)
      end),
      "Cancel queued delivery",
    },
    x = { call_view(Actions.toggle_resolve), "Resolve or reopen thread" },
    gl = { call_view(Actions.select_section), "Jump to a source section" },
    gf = { call_view(Actions.jump_source), "Go to code for the source section" },
    e = {
      function()
        view.context = view.context == 4 and 16 or 4
        Sync.render_detail(view)
      end,
      "Expand or collapse source context",
    },
    i = { with_thread(Actions.inspect), "Inspect thread and Git provenance" },
    gy = { call_view(Actions.copy_ref), "Copy thread reference for another agent" },
    ["?"] = {
      function()
        Layout.details(UI.help_lines)
      end,
      "Show inbox help",
    },
  }
  return mappings, find_thread
end

function M.attach(view, on_close)
  local mappings, find_thread = build_mappings(view, on_close)
  local delivery_keys = { s = true, gs = true, S = true, a = true, d = true, m = true }
  local thread_keys = {
    r = true,
    ge = true,
    gd = true,
    s = true,
    gs = true,
    q = true,
    ["?"] = true,
    gf = true,
    gl = true,
    ["g/"] = true,
    gz = true,
    gy = true,
  }
  local list_only = { v = true }
  vim.keymap.set("n", "/", find_thread, { buffer = view.list_buf, desc = "Find inbox conversation" })
  for _, buf in ipairs({ view.list_buf, view.source_buf, view.thread_buf }) do
    for key, mapping in pairs(mappings) do
      if (buf ~= view.thread_buf or thread_keys[key]) and (buf == view.list_buf or not list_only[key]) then
        local cb = mapping[1]
        if delivery_keys[key] then
          cb = function()
            if not view.sync.scope then
              return
            end
            local thread = Layout.selected(view)
            local foreign = thread and thread.foreign_worktree == true
            if view.scope_mode ~= "worktree" and foreign and (key == "s" or key == "a") then
              return Util.warn("Open the thread's worktree to deliver to or inspect its selected agent")
            end
            mapping[1]()
          end
        end
        vim.keymap.set("n", key, cb, { buffer = buf, desc = mapping[2] })
      end
    end
    for key, step in pairs({ ["<Tab>"] = 1, ["<S-Tab>"] = -1 }) do
      vim.keymap.set("n", key, function()
        local wins = { view.list_win, view.thread_win }
        if vim.api.nvim_win_is_valid(view.source_win) then
          wins[#wins + 1] = view.source_win
        end
        vim.api.nvim_set_current_win(wins[(vim.fn.index(wins, vim.api.nvim_get_current_win()) + step) % #wins + 1])
      end, { buffer = buf, desc = "Cycle inbox panels" })
    end
    for _, dir in ipairs({ "h", "j", "k", "l" }) do
      vim.keymap.set("n", "<C-" .. dir .. ">", function()
        vim.cmd("wincmd " .. dir)
      end, { buffer = buf, desc = "Move to the " .. dir .. " panel" })
    end
  end
  for _, key in ipairs({ "za", "zA", "zo", "zO", "zc", "zC", "zr", "zm", "zR", "zM" }) do
    vim.keymap.set("n", key, function()
      vim.cmd("normal! " .. (vim.v.count > 0 and tostring(vim.v.count) or "") .. key)
      Render.decorate_conversation(view)
    end, { buffer = view.thread_buf, desc = "Update message headers after " .. key })
  end
  bind_visual_maps(view)
end

return M
