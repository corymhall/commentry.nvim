---@module 'luassert'
local Actions = require("commentry.inbox.actions")
local Agent = require("commentry.inbox.agent")
local Api = require("commentry.inbox.api")
local CLI = require("commentry.inbox.cli")
local Evidence = require("commentry.inbox.evidence")
local Executor = require("commentry.executor")
local Layout = require("commentry.inbox.layout")
local Render = require("commentry.inbox.render")
local Reply = require("commentry.inbox.reply")
local Source = require("commentry.inbox.source")
local Sync = require("commentry.inbox.sync")
local Util = require("commentry.util")

describe("inbox review regressions", function()
  local root, checkout, previous_cwd, previous_state, previous_dir
  local orig_exec_call, orig_cli_scope, orig_cli_agent, orig_cli_exe, orig_system
  local orig_warn, orig_error, orig_info, warnings

  local function key(buf, lhs)
    for _, mapping in ipairs(vim.api.nvim_buf_get_keymap(buf, "n")) do
      if mapping.lhs == lhs then
        return mapping.callback()
      end
    end
    error("Missing inbox mapping " .. lhs)
  end

  local function await(start)
    local done, value, failure = false, nil, nil
    start(function(res, err)
      done, value, failure = true, res, err
    end)
    assert.is_true(vim.wait(4000, function()
      return done
    end))
    return value, failure
  end

  local function close_inbox()
    local buf = vim.fn.bufnr("commentry://inbox")
    if buf >= 0 then
      local win = vim.fn.bufwinid(buf)
      if win >= 0 then
        key(buf, "q")
      end
    end
  end

  before_each(function()
    root = vim.fn.tempname()
    vim.fn.mkdir(root, "p")
    checkout = assert(vim.uv.fs_realpath(root))
    previous_cwd, previous_state, previous_dir = vim.fn.getcwd(), vim.env.XDG_STATE_HOME, vim.env.COMMENTRY_INBOX_DIR
    orig_exec_call = Executor.call
    orig_cli_scope, orig_cli_agent, orig_cli_exe = CLI.scope, CLI.agent, CLI.executable
    orig_system = vim.system
    orig_warn, orig_error, orig_info = Util.warn, Util.error, Util.info
    warnings = {}
    Util.warn = function(message)
      warnings[#warnings + 1] = tostring(message)
    end
    Util.error = function(message)
      warnings[#warnings + 1] = tostring(message)
    end
    Util.info = function() end
    vim.env.XDG_STATE_HOME = checkout .. "/state"
    vim.env.COMMENTRY_INBOX_DIR = checkout .. "/state/commentry"
    Api.clear_scope()
    vim.cmd.cd(vim.fn.fnameescape(checkout))
  end)

  after_each(function()
    vim.cmd.stopinsert()
    close_inbox()
    Executor.call = orig_exec_call
    CLI.scope, CLI.agent, CLI.executable = orig_cli_scope, orig_cli_agent, orig_cli_exe
    vim.system = orig_system
    Util.warn, Util.error, Util.info = orig_warn, orig_error, orig_info
    Api.clear_scope()
    vim.cmd.cd(vim.fn.fnameescape(previous_cwd))
    vim.env.XDG_STATE_HOME = previous_state
    vim.env.COMMENTRY_INBOX_DIR = previous_dir
    vim.fn.delete(root, "rf")
  end)

  it("isolates sibling-worktree threads in project view for source compare, gf, s, and a", function()
    vim.fn.writefile({ "return 'local'" }, checkout .. "/app.lua")
    local sync_inputs, send_calls, agent_calls = {}, {}, {}
    local worktree_response = { id = "wt-local", worktree_key = "wk-local", name = "main" }

    CLI.scope = function(project, done)
      vim.schedule(function()
        done({
          project = project,
          directory = CLI.directory(),
          checkout = { repo_key = "repo-1", worktree_key = "wk-local", name = "Demo" },
        })
      end)
    end
    CLI.agent = function(subcommand, project, extra_args, _, done)
      agent_calls[#agent_calls + 1] = { subcommand = subcommand, project = project, args = extra_args }
      if done then
        vim.schedule(function()
          done({ state = "detached" })
        end)
      end
    end

    local function make_row(id, wt_id, title)
      return {
        id = id,
        project_id = "proj-1",
        worktree_id = wt_id,
        title = title,
        status = "open",
        author_kind = "human",
        author_label = vim.NIL,
        seen_seq = 2,
        last_seq = 2,
        content_seq = 2,
        created_at = 1700000000000,
        unread = false,
        unsent = true,
        delivery = vim.NIL,
      }
    end
    local function make_capture(thread_id, data)
      return {
        id = "cap-" .. thread_id,
        thread_id = thread_id,
        kind = "file",
        label = "app.lua",
        media_type = "text/plain",
        encoding = "text",
        data = data .. "\n",
        path = "app.lua",
        first_line = 1,
        start_offset = 0,
        end_offset = #data + 1,
        provenance = { filetype = "lua" },
      }
    end
    local rows = {
      ["t-sibling"] = {
        row = make_row("t-sibling", "wt-sibling", "Sibling thread"),
        capture = make_capture("t-sibling", "return 'sibling'"),
      },
      ["t-local"] = {
        row = make_row("t-local", "wt-local", "Local thread"),
        capture = make_capture("t-local", "return 'local'"),
      },
    }

    Executor.call = function(tool, input, done)
      if tool == "inbox.sync" then
        sync_inputs[#sync_inputs + 1] = vim.deepcopy(input)
        vim.schedule(function()
          done({
            unchanged = false,
            cursor = 2,
            project = { id = "proj-1", name = "Demo" },
            worktree = worktree_response,
            threads = { rows["t-sibling"].row, rows["t-local"].row },
            next = vim.NIL,
          })
        end)
      elseif tool == "inbox.thread" then
        local entry = rows[input.thread_id]
        vim.schedule(function()
          done({
            thread = entry.row,
            messages = {
              {
                id = "m-" .. input.thread_id,
                thread_id = input.thread_id,
                seq = 2,
                author_kind = "human",
                author_label = vim.NIL,
                body = entry.row.title,
                created_at = 1700000000000,
              },
            },
            captures = { entry.capture },
            snapshot = 2,
          })
        end)
      elseif tool == "inbox.locations" then
        vim.schedule(function()
          done({ items = {}, cursor = 0, has_more = false, snapshot = 2 })
        end)
      elseif tool == "deliveries.send" then
        send_calls[#send_calls + 1] = vim.deepcopy(input)
        vim.schedule(function()
          done({ items = {}, skipped_thread_ids = {}, cursor = 3 })
        end)
      else
        error("Unexpected tool: " .. tool)
      end
    end

    local view = assert(require("commentry.inbox").open("open", { project = checkout, whole = true }))
    local source_buf = view.source_buf
    assert.is_true(vim.wait(4000, function()
      return view.detail_thread == "t-sibling" and view.source_thread == "t-sibling"
    end))

    assert.are.same("project", sync_inputs[1].scope)
    assert.are.same("wk-local", sync_inputs[1].worktree_key)
    assert.are.same("wt-local", view.sync.worktree_id)

    local sibling = Layout.selected(view)
    assert.is_true(sibling.foreign_worktree)
    assert.is_nil(sibling.project)
    assert.is_falsy(view.outdated["t-sibling"])
    local _, sibling_outdated = Source.sections(sibling, view.context)
    assert.is_false(sibling_outdated)

    local source_text = table.concat(vim.api.nvim_buf_get_lines(source_buf, 0, -1, false), "\n")
    assert.is_truthy(source_text:find("Captured in another worktree", 1, true))
    assert.is_truthy(source_text:find("return 'sibling'", 1, true))
    assert.is_nil(source_text:find("return 'local'", 1, true))

    warnings = {}
    key(view.list_buf, "s")
    key(view.list_buf, "a")
    key(view.list_buf, "gf")
    assert.are.same({}, send_calls)
    assert.are.same({}, agent_calls)
    assert.are.same(view.list_win, vim.api.nvim_get_current_win())
    assert.are.same(3, #warnings)

    -- Even when local worktree does not exist yet in Executor (worktree = nil),
    -- sibling-worktree threads remain isolated.
    worktree_response = vim.NIL
    key(view.list_buf, "R")
    assert.is_true(vim.wait(4000, function()
      return #sync_inputs >= 2 and view.sync.worktree_id == nil
    end))
    assert.is_true(Layout.selected(view).foreign_worktree)
    key(view.list_buf, "s")
    assert.are.same({}, send_calls)

    -- Restore local worktree and select the local thread: source and gf target local checkout.
    worktree_response = { id = "wt-local", worktree_key = "wk-local", name = "main" }
    key(view.list_buf, "R")
    assert.is_true(vim.wait(4000, function()
      return view.sync.worktree_id == "wt-local"
    end))
    vim.api.nvim_win_set_cursor(view.list_win, { 2, 0 })
    vim.api.nvim_exec_autocmds("CursorMoved", { buffer = view.list_buf })
    assert.is_true(vim.wait(4000, function()
      return view.detail_thread == "t-local" and view.source_thread == "t-local"
    end))
    local local_thread = Layout.selected(view)
    assert.is_false(local_thread.foreign_worktree)
    assert.are.same(checkout, local_thread.project)
    local local_text = table.concat(vim.api.nvim_buf_get_lines(source_buf, 0, -1, false), "\n")
    assert.is_truthy(local_text:find("Matches saved snapshot", 1, true))
    key(view.list_buf, "gf")
    assert.are.same(checkout .. "/app.lua", vim.api.nvim_buf_get_name(vim.api.nvim_get_current_buf()))
  end)

  it("preserves edits typed while async inline reply save is in flight and freezes composer while saving", function()
    local pending_reply
    local reply_calls = {}
    local row = {
      id = "t-reply",
      project_id = "proj-1",
      worktree_id = "wt-1",
      title = "Async save thread",
      status = "open",
      author_kind = "human",
      author_label = vim.NIL,
      seen_seq = 1,
      last_seq = 1,
      content_seq = 1,
      created_at = 1700000000000,
      unread = false,
      unsent = false,
      delivery = vim.NIL,
    }
    CLI.scope = function(project, done)
      vim.schedule(function()
        done({
          project = project,
          directory = CLI.directory(),
          checkout = { repo_key = "repo-1", worktree_key = "wk-1", name = "Demo" },
        })
      end)
    end
    Executor.call = function(tool, input, done)
      if tool == "inbox.sync" then
        vim.schedule(function()
          done({
            unchanged = false,
            cursor = row.last_seq,
            project = { id = "proj-1", name = "Demo" },
            worktree = { id = "wt-1", name = "main" },
            threads = { row },
            next = vim.NIL,
            thread = {
              summary = row,
              messages = {
                {
                  id = "m-1",
                  thread_id = "t-reply",
                  seq = 1,
                  author_kind = "human",
                  author_label = vim.NIL,
                  body = "Opening message",
                  created_at = 1700000000000,
                },
              },
              captures = {},
            },
          })
        end)
      elseif tool == "inbox.locations" then
        vim.schedule(function()
          done({ items = {}, cursor = 0, has_more = false, snapshot = 1 })
        end)
      elseif tool == "threads.reply" then
        reply_calls[#reply_calls + 1] = vim.deepcopy(input)
        pending_reply = done
      else
        error("Unexpected tool: " .. tool)
      end
    end

    local view = assert(require("commentry.inbox").open("open", { project = checkout }))
    assert.is_true(vim.wait(4000, function()
      return view.detail_thread == "t-reply" and view.reply ~= nil
    end))

    key(view.list_buf, "r")
    vim.cmd.stopinsert()
    vim.api.nvim_buf_set_lines(view.thread_buf, -2, -1, false, { "First draft" })
    vim.cmd.write()
    assert.is_truthy(pending_reply)
    assert.are.same(1, #reply_calls)
    assert.are.same("First draft", reply_calls[1].body)

    -- Type additional text while the first save is still in flight.
    vim.api.nvim_buf_set_lines(view.thread_buf, -1, -1, false, { "Second line typed during save" })

    -- First save completes; newer edits must stay intact and modified.
    row.last_seq, row.content_seq = 2, 2
    local first_done = pending_reply
    pending_reply = nil
    first_done({ message = { id = "m-2", body = "First draft" }, capture_ids = {}, thread = row, cursor = 2 })
    vim.wait(100)

    assert.is_true(vim.bo[view.thread_buf].modified)
    assert.is_true(vim.bo[view.thread_buf].modifiable)
    local buf_text = table.concat(vim.api.nvim_buf_get_lines(view.thread_buf, 0, -1, false), "\n")
    assert.is_truthy(buf_text:find("Second line typed during save", 1, true))
    assert.is_true(Reply.unsaved(view, nil, "t-reply"))

    -- Saving again sends a fresh key with the newer text.
    vim.cmd.write()
    assert.is_truthy(pending_reply)
    assert.are.same(2, #reply_calls)
    assert.are_not.same(reply_calls[1].key, reply_calls[2].key)
    assert.is_truthy(reply_calls[2].body:find("Second line typed during save", 1, true))
    pending_reply({ message = { id = "m-3", body = reply_calls[2].body }, capture_ids = {}, thread = row, cursor = 3 })
    assert.is_true(vim.wait(1000, function()
      return not vim.bo[view.thread_buf].modified
    end))

    -- Popup composer freezes modifiable while save is in flight and restores on error.
    local pending_compose
    local popup = Layout.compose("Compose test", { "Popup body" }, function(_, finish)
      pending_compose = finish
    end)
    assert.is_truthy(popup)
    vim.cmd.stopinsert()
    key(popup.bufnr, "<CR>")
    assert.is_truthy(pending_compose)
    assert.is_false(vim.bo[popup.bufnr].modifiable)
    pending_compose(false)
    assert.is_true(vim.api.nvim_win_is_valid(popup.winid))
    assert.is_true(vim.bo[popup.bufnr].modifiable)
    key(popup.bufnr, "<CR>")
    assert.is_false(vim.bo[popup.bufnr].modifiable)
    pending_compose({ id = "created" })
    assert.is_false(popup.winid ~= nil and vim.api.nvim_win_is_valid(popup.winid))
  end)

  it("retries a failed read acknowledgement at the same sequence with the same deterministic key", function()
    local read_calls = {}
    local row = {
      id = "t-read",
      project_id = "proj-1",
      worktree_id = "wt-1",
      title = "Unread thread",
      status = "open",
      author_kind = "agent",
      author_label = "pi",
      seen_seq = 0,
      last_seq = 5,
      content_seq = 5,
      created_at = 1700000000000,
      unread = true,
      unsent = false,
      delivery = vim.NIL,
    }
    CLI.scope = function(project, done)
      vim.schedule(function()
        done({
          project = project,
          directory = CLI.directory(),
          checkout = { repo_key = "repo-1", worktree_key = "wk-1", name = "Demo" },
        })
      end)
    end
    Executor.call = function(tool, input, done)
      if tool == "inbox.sync" then
        vim.schedule(function()
          done({
            unchanged = false,
            cursor = 5,
            project = { id = "proj-1", name = "Demo" },
            worktree = { id = "wt-1", name = "main" },
            threads = { row },
            next = vim.NIL,
            thread = {
              summary = row,
              messages = {
                {
                  id = "m-5",
                  thread_id = "t-read",
                  seq = 5,
                  author_kind = "agent",
                  author_label = "pi",
                  body = "Unread reply",
                  created_at = 1700000000000,
                },
              },
              captures = {},
            },
          })
        end)
      elseif tool == "inbox.locations" then
        vim.schedule(function()
          done({ items = {}, cursor = 0, has_more = false, snapshot = 5 })
        end)
      elseif tool == "threads.read_state" then
        read_calls[#read_calls + 1] = vim.deepcopy(input)
        vim.schedule(function()
          if #read_calls == 1 then
            done(nil, "Transient failure")
          else
            done({ thread = row, cursor = 5 })
          end
        end)
      else
        error("Unexpected tool: " .. tool)
      end
    end

    local view = assert(require("commentry.inbox").open("open", { project = checkout }))
    assert.is_true(vim.wait(4000, function()
      return view.detail_thread == "t-read" and view.reply ~= nil
    end))

    Sync.mark_read(view, true)
    assert.is_true(vim.wait(2000, function()
      return #read_calls == 1 and view.sync.seen["t-read"] == nil
    end))

    Sync.mark_read(view, true)
    assert.is_true(vim.wait(2000, function()
      return #read_calls == 2 and not Layout.selected(view).unread
    end))
    assert.are.same(read_calls[1].key, read_calls[2].key)
    assert.are.same("seen-t-read-5", read_calls[2].key)
    assert.are.same(5, read_calls[2].seen_seq)
  end)

  it("does not mark another thread read when resolving an unread thread", function()
    local pending_resolve
    local read_calls = {}
    local function make_row(id, title)
      return {
        id = id,
        project_id = "proj-1",
        worktree_id = "wt-1",
        title = title,
        status = "open",
        author_kind = "agent",
        author_label = "pi",
        seen_seq = 0,
        last_seq = 3,
        content_seq = 3,
        created_at = 1700000000000,
        unread = true,
        unsent = false,
        delivery = vim.NIL,
      }
    end
    local rows = { make_row("t-a", "Thread A"), make_row("t-b", "Thread B") }
    CLI.scope = function(project, done)
      vim.schedule(function()
        done({
          project = project,
          directory = CLI.directory(),
          checkout = { repo_key = "repo-1", worktree_key = "wk-1", name = "Demo" },
        })
      end)
    end
    Executor.call = function(tool, input, done)
      if tool == "inbox.sync" then
        vim.schedule(function()
          done({
            unchanged = false,
            cursor = 3,
            project = { id = "proj-1", name = "Demo" },
            worktree = { id = "wt-1", name = "main" },
            threads = rows,
            next = vim.NIL,
          })
        end)
      elseif tool == "inbox.thread" then
        local target = input.thread_id == "t-a" and rows[1] or rows[2]
        vim.schedule(function()
          done({
            thread = target,
            messages = {
              {
                id = "m-" .. target.id,
                thread_id = target.id,
                seq = 3,
                author_kind = "agent",
                author_label = "pi",
                body = target.title,
                created_at = 1700000000000,
              },
            },
            captures = {},
            snapshot = 3,
          })
        end)
      elseif tool == "inbox.locations" then
        vim.schedule(function()
          done({ items = {}, cursor = 0, has_more = false, snapshot = 3 })
        end)
      elseif tool == "threads.resolve" then
        pending_resolve = done
      elseif tool == "threads.read_state" then
        read_calls[#read_calls + 1] = vim.deepcopy(input)
        vim.schedule(function()
          done({ thread = rows[2], cursor = 3 })
        end)
      else
        error("Unexpected tool: " .. tool)
      end
    end

    local view = assert(require("commentry.inbox").open("open", { project = checkout }))
    assert.is_true(vim.wait(4000, function()
      return view.detail_thread == "t-a"
    end))

    Actions.toggle_resolve(view)
    assert.is_truthy(pending_resolve)

    -- Move selection to unread thread B while resolve(A) is still in flight.
    vim.api.nvim_win_set_cursor(view.list_win, { 2, 0 })
    vim.api.nvim_exec_autocmds("CursorMoved", { buffer = view.list_buf })
    assert.is_true(vim.wait(4000, function()
      return view.detail_thread == "t-b"
    end))

    rows[1].status = "resolved"
    pending_resolve({ thread = rows[1], cursor = 4 })
    vim.wait(200)
    assert.are.same({}, read_calls)
  end)

  it("invalidates cached scope when overrides.json changes externally and resolves fresh on write", function()
    local overrides_dir = CLI.directory()
    vim.fn.mkdir(overrides_dir, "p")
    local overrides_path = vim.fs.joinpath(overrides_dir, "overrides.json")
    vim.fn.writefile({ '{"proj":"A"}' }, overrides_path)

    local current_project_id = "proj-a"
    local scope_calls, create_calls = 0, {}
    CLI.scope = function(project, done)
      scope_calls = scope_calls + 1
      local pid = current_project_id
      vim.schedule(function()
        done({
          project = project,
          directory = CLI.directory(),
          override = { project_id = pid },
          checkout = { repo_key = "repo-1", worktree_key = "wk-1", name = "Demo" },
        })
      end)
    end
    Executor.call = function(tool, input, done)
      if tool == "threads.create" then
        create_calls[#create_calls + 1] = vim.deepcopy(input)
        vim.schedule(function()
          done({ thread = { id = "t-new" }, project_id = input.project_id, cursor = 1 })
        end)
      else
        error("Unexpected tool: " .. tool)
      end
    end

    local first = assert(await(function(done)
      Api.resolve_scope(checkout, done)
    end))
    assert.are.same("proj-a", first.override.project_id)
    assert.are.same(1, scope_calls)
    assert.are.same("proj-a", Api.cached_scope(checkout).override.project_id)

    -- External process rebinds overrides.json to proj-b without notifying Neovim.
    current_project_id = "proj-b"
    vim.fn.writefile({ '{"proj":"B"}' }, overrides_path)
    assert.is_nil(Api.cached_scope(checkout))

    -- Opening a composer after the external rebind resolves proj-b on save.
    local popup = Actions.new_thread(nil, { "Fresh binding thread" }, nil, checkout)
    assert.is_truthy(popup)
    vim.cmd.stopinsert()
    key(popup.bufnr, "<CR>")
    assert.is_true(vim.wait(4000, function()
      return #create_calls == 1
    end))
    assert.are.same("proj-b", create_calls[1].project_id)
    assert.are.same(2, scope_calls)
  end)

  it("preserves and renders second and subsequent text and quote captures", function()
    local detail = Evidence.detail({
      { id = "c1", kind = "text", label = "First note", encoding = "text", data = "alpha line\n" },
      { id = "c2", kind = "text", label = "Second note", encoding = "text", data = "beta line\n" },
      {
        id = "c3",
        kind = "quote",
        label = "Quoted context",
        encoding = "text",
        data = "gamma quote\n",
        provenance = { origin = "thread:t0" },
      },
    })
    assert.are.same({ "alpha line" }, detail.source.lines)
    assert.are.same(2, #detail.attachments)

    local thread = {
      title = "Multi-text thread",
      source = detail.source,
      attachments = detail.attachments,
      patches = detail.patches,
    }
    local sections = Source.sections(thread)
    assert.are.same(3, #sections)

    local buf = vim.api.nvim_create_buf(false, true)
    local ok, err = pcall(function()
      Render.highlights()
      Render.source({ source_buf = buf }, thread, sections)
      local text = table.concat(vim.api.nvim_buf_get_lines(buf, 0, -1, false), "\n")
      assert.is_truthy(text:find("alpha line", 1, true))
      assert.is_truthy(text:find("Second note", 1, true))
      assert.is_truthy(text:find("beta line", 1, true))
      assert.is_truthy(text:find("Quoted context", 1, true))
      assert.is_truthy(text:find("gamma quote", 1, true))
    end)
    vim.api.nvim_buf_delete(buf, { force = true })
    assert.is_true(ok, tostring(err))

    -- Mixed file capture followed by text capture renders cleanly without crashing.
    local mixed = Evidence.detail({
      {
        id = "f1",
        kind = "file",
        label = "demo.lua",
        encoding = "text",
        data = "return 1\n",
        path = "demo.lua",
        first_line = 1,
        start_offset = 0,
        end_offset = 9,
      },
      { id = "t2", kind = "text", label = "Extra log", encoding = "text", data = "stack trace\n" },
    })
    local mixed_sections = Source.sections({
      project = checkout,
      source = mixed.source,
      attachments = mixed.attachments,
      patches = mixed.patches,
    })
    assert.are.same(2, #mixed_sections)
    assert.are.same("Extra log", mixed_sections[2].title)
    assert.are.same(1, #Source.locations({ source = mixed.source, attachments = mixed.attachments }))
  end)

  it(
    "requires confirmed recipient, passes --target and --session, fences cancel, and honors CLI directory rules",
    function()
      local status_reply, deliver_args, executor_calls = nil, {}, {}
      CLI.agent = function(subcommand, _, extra_args, _, done)
        if subcommand == "status" then
          vim.schedule(function()
            done(status_reply)
          end)
        elseif subcommand == "deliver" then
          deliver_args[#deliver_args + 1] = vim.deepcopy(extra_args)
          vim.schedule(function()
            done({ submitted = true })
          end)
        else
          error("Unexpected agent subcommand: " .. subcommand)
        end
      end
      Executor.call = function(tool, input, done)
        executor_calls[#executor_calls + 1] = { tool = tool, input = vim.deepcopy(input) }
        vim.schedule(function()
          if tool == "deliveries.send" then
            done({
              items = { { thread_id = input.thread_id, delivery_id = "del-1", generation = 2, mode = input.mode } },
              skipped_thread_ids = {},
              cursor = 1,
            })
          elseif tool == "deliveries.cancel" then
            done({ delivery_id = input.delivery_id or "del-1", thread_id = "t-1", cursor = 2 })
          else
            error("Unexpected tool: " .. tool)
          end
        end)
      end

      local scope = { checkout = { repo_key = "repo-1", worktree_key = "wk-1", name = "Demo" } }

      -- 1) pi-native without a confirmed session must NOT substitute status.agent.id.
      status_reply = { state = "working", transport = "pi-native", session = "", agent = { id = "rex/pi/1" } }
      await(function(done)
        Agent.send(checkout, scope, "t-1", "queue", done)
      end)
      assert.are.same("deliveries.send", executor_calls[1].tool)
      assert.is_nil(executor_calls[1].input.target_session)
      assert.are.same({}, deliver_args)

      -- steer mode refuses an unconfirmed pi-native recipient entirely.
      await(function(done)
        Agent.send(checkout, scope, "t-1", "steer", done)
      end)
      assert.are.same(1, #executor_calls)

      -- 2) Confirmed pi-native passes both --target and --session.
      status_reply = { state = "idle", transport = "pi-native", session = "pi-session-42", agent = { id = "rex/pi/1" } }
      await(function(done)
        Agent.send(checkout, scope, "t-1", "queue", done)
      end)
      assert.are.same("pi-session-42", executor_calls[2].input.target_session)
      assert.are.same({ "--mode", "queue", "--target", "rex/pi/1", "--session", "pi-session-42" }, deliver_args[1])

      -- 3) Confirmed rex passes both --target and --session.
      status_reply = { state = "working", transport = "rex", agent = { id = "rex/codex/7" } }
      await(function(done)
        Agent.send(checkout, scope, "t-1", "steer", done)
      end)
      assert.are.same("rex/codex/7", executor_calls[3].input.target_session)
      assert.are.same({ "--mode", "steer", "--target", "rex/codex/7", "--session", "rex/codex/7" }, deliver_args[2])

      -- 4) Agent.cancel fences with delivery_id and generation (and omits thread_id).
      await(function(done)
        Agent.cancel({ id = "t-1", delivery = { id = "del-9", state = "queued", generation = 4 } }, done)
      end)
      assert.are.same("deliveries.cancel", executor_calls[4].tool)
      assert.are.same("del-9", executor_calls[4].input.delivery_id)
      assert.are.same(4, executor_calls[4].input.generation)
      assert.is_true(executor_calls[4].input.queued_only)
      assert.is_nil(executor_calls[4].input.thread_id)

      -- 5) CLI.run only passes --directory when opts.directory is explicitly supplied.
      local captured_argv = {}
      CLI.executable = function()
        return "/fake/commentry"
      end
      vim.system = function(argv, _, on_exit)
        captured_argv[#captured_argv + 1] = vim.deepcopy(argv)
        vim.schedule(function()
          on_exit({ code = 0, stdout = '{"ok":true,"result":{}}', stderr = "" })
        end)
      end
      await(function(done)
        CLI.run({ "scope" }, nil, done)
      end)
      await(function(done)
        CLI.run({ "scope" }, { directory = "/explicit/dir" }, done)
      end)
      assert.are.same({ "/fake/commentry", "scope" }, captured_argv[1])
      assert.are.same({ "/fake/commentry", "--directory", "/explicit/dir", "scope" }, captured_argv[2])
      assert.are.same("/explicit/dir", CLI.directory({ directory = "/explicit/dir" }))
      assert.are.same(checkout .. "/state/commentry", CLI.directory())
    end
  )
end)
