local function read_env(name, default)
  local value = vim.env[name]
  if type(value) ~= "string" or value == "" then
    return default
  end
  return value
end

local function read_env_number(name, default)
  local value = tonumber(read_env(name, ""))
  if type(value) ~= "number" or value <= 0 then
    return default
  end
  return math.floor(value)
end

local root = assert(vim.env.COMMENTRY_REPO_ROOT, "COMMENTRY_REPO_ROOT is required")
vim.opt.runtimepath:prepend(root)

local Bridge = dofile(root .. "/scripts/ui_bridge.lua")
local cache = assert(vim.env.COMMENTRY_UI_CACHE, "COMMENTRY_UI_CACHE is required")
local cwd = assert(vim.env.COMMENTRY_UI_CWD, "COMMENTRY_UI_CWD is required")
local out_dir = read_env("COMMENTRY_UI_OUT_DIR", cwd)
local scenario = read_env("COMMENTRY_UI_SCENARIO", "inbox")
local columns = read_env_number("COMMENTRY_UI_COLUMNS", 220)
local lines = read_env_number("COMMENTRY_UI_LINES", 18)

local bridge = Bridge.Bridge.new({
  cmd = "nvim",
  args = {
    "--embed",
    "--clean",
    "-u",
    root .. "/scripts/ui-init.lua",
  },
  cwd = cwd,
  env = {
    COMMENTRY_REPO_ROOT = root,
    COMMENTRY_UI_CACHE = cache,
  },
  width = columns,
  height = lines,
})

local ok, err = xpcall(function()
  bridge:request("nvim_ui_attach", {
    columns,
    lines,
    {
      rgb = true,
      ext_linegrid = true,
      ext_multigrid = true,
    },
  }, 5000)

  bridge:wait_for_flush(5000)
  if scenario == "inbox" then
    bridge:request("nvim_exec_lua", {
      [[
        vim.env.COMMENTRY_INBOX_DIR = vim.fn.getcwd() .. "/inbox-data"
        vim.cmd.edit("demo.lua")
        local buf = vim.api.nvim_get_current_buf()
        vim.api.nvim_buf_set_lines(buf, 0, -1, false, {
          "local function request(url, retries)",
          "  for attempt = 1, retries do",
          "    local result = fetch(url)",
          "    if result.ok then return result end",
          "  end",
          "end",
        })
        local Api = require("commentry.inbox.api")
        local Evidence = require("commentry.inbox.evidence")
        local Source = require("commentry.inbox.source")
        local function await(start)
          local done, value, failure = false, nil, nil
          start(function(res, err_msg)
            done, value, failure = true, res, err_msg
          end)
          assert(vim.wait(8000, function() return done end), "Async fixture call timed out")
          assert(value ~= nil, tostring(failure))
          return value
        end
        function _G.capture_call(tool, input)
          input = vim.tbl_extend("force", {}, input or {})
          if not tool:match("^inbox%.") and tool ~= "deliveries.get" then
            input.key = Api.key()
          end
          return await(function(done) Api.call(tool, input, done) end)
        end
        local capture = assert(Source.capture(buf, 2, 4))
        local scope = await(function(done) Api.resolve_scope(capture.project, done) end)
        local function create_thread(input)
          return await(function(done) Api.create(scope, input, Api.key(), done) end)
        end
        local function post(thread, body)
          capture_call("threads.reply", { thread_id = thread, body = body })
        end
        local function send_active(thread)
          local sent = capture_call("deliveries.send", { thread_id = thread, target_session = "fixture-agent" })
          return sent.items[1]
        end
        local function answer(thread, body)
          local item = send_active(thread)
          capture_call("deliveries.ack", { delivery_id = item.delivery_id, generation = item.generation })
          capture_call("deliveries.finish", { delivery_id = item.delivery_id, generation = item.generation, body = body, harness = "pi" })
        end
        capture.body = "Can we cap the total time spent retrying?"
        local id = create_thread(capture)
        answer(id, "Added a shared deadline. Retries now stop after ten seconds.")
        vim.api.nvim_buf_set_lines(buf, 1, 1, false, { "  local deadline = clock() + 10" })
        vim.api.nvim_buf_set_lines(buf, 3, 3, false, { '    if clock() >= deadline then return nil, "timeout" end' })
        create_thread({
          project = capture.project,
          body = "Include both candidate locations in this error.",
          source = { kind = "text", lines = { "Found two matching excerpts.", "Unable to choose a destination." } },
        })
        _G.capture_general = create_thread({
          project = capture.project,
          body = "Can we make the next milestone smaller?",
          tags = { "ideas", "ui" },
        })
        answer(capture_general, "Yes. Ship source navigation first, then improve the thread layout.")
        post(capture_general, "Keep the existing captures and reply drafts intact.")
        answer(capture_general, "Agreed. Those invariants stay unchanged; this is a presentation change.")
        local question = create_thread({
          project = capture.project,
          body = "The timeout branch returns nil without explaining why. The parser wrapper and tests also need review.",
          tags = { "feedback" },
          source = { kind = "text", lines = { "From our chat: retries share a ten second deadline." }, origin = "clipboard" },
        })
        local location = assert(Source.capture(buf, 3, 6))
        local file_cap = assert(Evidence.capture(location.source))
        local diff_cap = {
          kind = "diff",
          label = "Timeout result before -> after the local fix",
          media_type = "text/x-diff",
          encoding = "text",
          data = table.concat({
            "--- a/demo.lua",
            "+++ b/demo.lua",
            "@@ -1,2 +1,2 @@",
            "-if clock() >= deadline then return nil end",
            '+if clock() >= deadline then return nil, "timeout" end',
          }, "\n") .. "\n",
        }
        capture_call("threads.reply", {
          thread_id = question,
          body = "Will callers still receive partial results?",
          captures = { file_cap, diff_cap },
        })
        vim.api.nvim_buf_set_lines(buf, 0, 0, false, { "-- Requests share one deadline across all attempts." })
        _G.commentry_capture_delivery = send_active(question)
        _G.commentry_capture_view = assert(require("commentry.inbox").open(nil, { thread = question }))
        assert(vim.wait(4000, function() return commentry_capture_view.detail_thread == question end))
        return true
      ]],
      {},
    }, 10000)
    bridge:wait_for_flush(5000)
    local snapshot = bridge.screen:snapshot("rpc-inbox")
    Bridge.write_snapshot_files(snapshot, bridge.screen, out_dir, "rpc-inbox")
    bridge:request("nvim_exec_lua", {
      [[
      capture_call("deliveries.ack", {
        delivery_id = commentry_capture_delivery.delivery_id,
        generation = commentry_capture_delivery.generation,
      })
      local view = _G.commentry_capture_view
      for _, map in ipairs(vim.api.nvim_buf_get_keymap(view.list_buf, "n")) do
        if map.lhs == "R" then map.callback(); break end
      end
      assert(vim.wait(4000, function()
        local lines = vim.api.nvim_buf_get_lines(view.thread_buf, 0, -1, false)
        return table.concat(lines, "\n"):find("Working", 1, true) ~= nil
      end))
      return true
    ]],
      {},
    }, 5000)
    bridge:wait_for_flush(5000)
    local fetched = bridge.screen:snapshot("rpc-inbox-fetched")
    Bridge.write_snapshot_files(fetched, bridge.screen, out_dir, "rpc-inbox-fetched")
    bridge:request("nvim_exec_lua", {
      [[
      local view = _G.commentry_capture_view
      vim.api.nvim_set_current_win(view.source_win)
      for row, line in ipairs(vim.api.nvim_buf_get_lines(view.source_buf, 0, -1, false)) do
        if line:find('if clock()', 1, true) then
          vim.api.nvim_win_set_cursor(view.source_win, {row, 0})
          vim.cmd('normal! zv')
          break
        end
      end
      vim.cmd('normal! Vj')
      for _, map in ipairs(vim.api.nvim_buf_get_keymap(view.source_buf, 'x')) do
        if map.lhs == 'r' then map.callback(); break end
      end
      vim.cmd.stopinsert()
      vim.api.nvim_buf_set_lines(view.thread_buf, -2, -1, false, {'Could we make this timeout message clearer?'})
      vim.api.nvim_win_set_cursor(view.thread_win, {vim.api.nvim_buf_line_count(view.thread_buf), 0})
      vim.cmd('normal! zb')
      return true
    ]],
      {},
    }, 5000)
    bridge:wait_for_flush(5000)
    local reply = bridge.screen:snapshot("rpc-inbox-reply")
    Bridge.write_snapshot_files(reply, bridge.screen, out_dir, "rpc-inbox-reply")
    bridge:request("nvim_exec_lua", {
      [[
      local view = _G.commentry_capture_view
      for _, map in ipairs(vim.api.nvim_buf_get_keymap(view.list_buf, "n")) do
        if map.lhs == "gf" then map.callback(); break end
      end
      return true
    ]],
      {},
    }, 5000)
    bridge:wait_for_flush(5000)
    local code = bridge.screen:snapshot("rpc-inbox-code")
    Bridge.write_snapshot_files(code, bridge.screen, out_dir, "rpc-inbox-code")
    bridge:request("nvim_exec_lua", {
      [[
      local view = _G.commentry_capture_view
      vim.api.nvim_set_current_tabpage(view.tab)
      vim.api.nvim_set_current_win(view.thread_win)
      for row, line in ipairs(vim.api.nvim_buf_get_lines(view.thread_buf, 0, -1, false)) do
        if line:find('timeout branch', 1, true) then
          vim.api.nvim_win_set_cursor(view.thread_win, {row, 0})
          vim.cmd('normal! zvV')
          break
        end
      end
      for _, map in ipairs(vim.api.nvim_buf_get_keymap(view.thread_buf, 'x')) do
        if map.lhs == 'mn' then map.callback(); break end
      end
      vim.cmd.stopinsert()
      return true
    ]],
      {},
    }, 5000)
    bridge:wait_for_flush(5000)
    local fork = bridge.screen:snapshot("rpc-inbox-selection-thread")
    Bridge.write_snapshot_files(fork, bridge.screen, out_dir, "rpc-inbox-selection-thread")
    bridge:request("nvim_exec_lua", {
      [[
      for _, map in ipairs(vim.api.nvim_buf_get_keymap(0, 'n')) do
        if map.lhs == 'q' then map.callback(); break end
      end
      return true
    ]],
      {},
    }, 5000)
    bridge:request("nvim_exec_lua", {
      [[
      local view = assert(require("commentry.inbox").open(nil, {thread = capture_general}))
      assert(vim.wait(4000, function() return view.detail_thread == capture_general end))
      assert(not vim.api.nvim_win_is_valid(view.source_win))
      return true
    ]],
      {},
    }, 5000)
    bridge:wait_for_flush(5000)
    local thread_only = bridge.screen:snapshot("rpc-inbox-thread-only")
    Bridge.write_snapshot_files(thread_only, bridge.screen, out_dir, "rpc-inbox-thread-only")
    return
  end
  bridge:request("nvim_exec_lua", {
    [[
    vim.env.COMMENTRY_INBOX_DIR = vim.fn.getcwd() .. "/inbox-data"
    vim.cmd("Commentry open")
    return true
  ]],
    {},
  }, 5000)

  bridge:wait_until(5000, function()
    local result = bridge:request("nvim_exec_lua", {
      [[
        local diffview = require("commentry.diffview")
        local view = diffview.get_current_view()
        return type(view) == "table" and view.ready == true
      ]],
      {},
    }, 5000)
    return result == true
  end)
  bridge:wait_for_flush(5000)

  bridge:wait_until(5000, function()
    local ok_ctx = bridge:request("nvim_exec_lua", {
      [[
        local diffview = require("commentry.diffview")
        local view = diffview.get_current_view()
        if type(view) ~= "table" then
          return false
        end
        local slot = view.cur_entry and view.cur_entry.layout.b
        if not slot or not slot.file or not slot.file.bufnr then return false end
        local wins = vim.fn.win_findbuf(slot.file.bufnr)
        if #wins == 0 then return false end
        vim.api.nvim_set_current_win(wins[1])
        local context = diffview.current_file_context()
        if not context then
          return false
        end
        vim.api.nvim_win_set_cursor(0, { 2, 0 })
        return true
      ]],
      {},
    }, 5000)
    return ok_ctx == true
  end)
  bridge:wait_for_flush(5000)

  if scenario == "popup" then
    bridge:request("nvim_input", { "mc" }, 2000)
    bridge:wait_until(5000, function()
      for _, window in pairs(bridge.screen.windows) do
        if window.kind == "float" and not window.hidden then
          return true
        end
      end
      return false
    end)
    local snapshot = bridge.screen:snapshot("rpc-comment-popup")
    Bridge.write_snapshot_files(snapshot, bridge.screen, out_dir, "rpc-comment-popup")
    return
  end

  if scenario == "diffview" then
    bridge:request("nvim_exec_lua", {
      [[
      local source_buf = vim.api.nvim_get_current_buf()
      vim.cmd("normal! Vj")
      local comment
      for _, map in ipairs(vim.api.nvim_buf_get_keymap(source_buf, "x")) do
        if map.lhs == "mc" then comment = map.callback; break end
      end
      assert(comment, "Missing Diffview range mapping")()
      local buf = vim.api.nvim_get_current_buf()
      vim.api.nvim_buf_set_lines(buf, 0, -1, false, {"Can this name explain the changed value?", "", "This selection covers both the renamed value and the extra flag. Please keep those changes easy to understand together."})
      for _, map in ipairs(vim.api.nvim_buf_get_keymap(buf, "n")) do
        if map.lhs:lower() == "<c-s>" then map.callback(); break end
      end
      assert(vim.wait(4000, function()
        return vim.api.nvim_get_current_buf() == source_buf
      end), "Composer did not close after async save")
      require("commentry.diffview").refresh()
      local context = assert(require("commentry.diffview").current_file_context())
      local ns = vim.api.nvim_create_namespace("commentry.inbox.locations")
      assert(vim.wait(4000, function()
        return #vim.api.nvim_buf_get_extmarks(context.bufnr, ns, 0, -1, {}) > 0
      end), "Missing inbox marker")
      vim.cmd.redraw()
      return true
    ]],
      {},
    }, 10000)
    local flushes = bridge.screen.flushes
    bridge:request("nvim_command", { "redraw!" }, 5000)
    bridge:wait_until(5000, function()
      return bridge.screen.flushes > flushes
    end)
    local snapshot = bridge.screen:snapshot("rpc-diffview-inbox")
    Bridge.write_snapshot_files(snapshot, bridge.screen, out_dir, "rpc-diffview-inbox")
    bridge:request("nvim_exec_lua", {
      [[
      require("commentry.inbox.locations").open_at_cursor()
      assert(vim.api.nvim_buf_get_name(0) == "commentry://inbox", "Thread did not open")
      local thread_buf = vim.fn.bufnr("commentry://thread")
      assert(vim.wait(4000, function()
        return thread_buf >= 0 and table.concat(vim.api.nvim_buf_get_lines(thread_buf, 0, -1, false), "\n"):find("Can this name explain", 1, true) ~= nil
      end), "Thread did not hydrate")
      return true
    ]],
      {},
    }, 5000)
    bridge:wait_for_flush(5000)
    local inbox = bridge.screen:snapshot("rpc-diffview-thread")
    Bridge.write_snapshot_files(inbox, bridge.screen, out_dir, "rpc-diffview-thread")
    bridge:request("nvim_exec_lua", {
      [[
      local buf = vim.api.nvim_get_current_buf()
      for _, map in ipairs(vim.api.nvim_buf_get_keymap(buf, "n")) do
        if map.lhs == "ge" then map.callback(); break end
      end
      assert(vim.api.nvim_get_current_buf() ~= buf, "Draft editor did not open")
      assert(vim.api.nvim_buf_get_lines(0, 0, 1, false)[1] == "Can this name explain the changed value?", "Missing saved body")
      return true
    ]],
      {},
    }, 5000)
    bridge:wait_for_flush(5000)
    local editor = bridge.screen:snapshot("rpc-pending-review-editor")
    Bridge.write_snapshot_files(editor, bridge.screen, out_dir, "rpc-pending-review-editor")
    return
  end

  error(("Unknown scenario: %s"):format(scenario))
end, debug.traceback)

bridge:close()

if not ok then
  error(err)
end
