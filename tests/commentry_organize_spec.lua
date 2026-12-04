---@module 'luassert'
local Api = require("commentry.inbox.api")
local CLI = require("commentry.inbox.cli")
local Executor = require("commentry.executor")
local Organize = require("commentry.inbox.organize")
local Util = require("commentry.util")

describe("inbox scopes, tags, and organize actions", function()
  local root, checkout, previous_cwd, previous_state, previous_dir
  local orig_exec_call, orig_cli_scope, orig_cli_agent, orig_select, orig_input, orig_warn, orig_error, orig_info
  local warnings

  local function normalize_lhs(lhs)
    return lhs:match("^<") and lhs:lower() or lhs
  end

  local function key(buf, lhs)
    local target = normalize_lhs(lhs)
    for _, mapping in ipairs(vim.api.nvim_buf_get_keymap(buf, "n")) do
      if normalize_lhs(mapping.lhs) == target then
        return mapping.callback()
      end
    end
    error("Missing inbox mapping " .. lhs)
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
    orig_cli_scope, orig_cli_agent = CLI.scope, CLI.agent
    orig_select, orig_input = vim.ui.select, vim.ui.input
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
    CLI.scope, CLI.agent = orig_cli_scope, orig_cli_agent
    vim.ui.select, vim.ui.input = orig_select, orig_input
    Util.warn, Util.error, Util.info = orig_warn, orig_error, orig_info
    Api.clear_scope()
    vim.cmd.cd(vim.fn.fnameescape(previous_cwd))
    vim.env.XDG_STATE_HOME = previous_state
    vim.env.COMMENTRY_INBOX_DIR = previous_dir
    vim.fn.delete(root, "rf")
  end)

  it("parses scope, filter, and tag arguments and rejects invalid slugs", function()
    assert.are.same({ scope_mode = "all", tag = "ideas" }, Organize.parse_inbox_args("#Ideas"))
    assert.are.same(
      { scope_mode = "unassigned", filter = "unread", tag = "backlog" },
      Organize.parse_inbox_args("unread #backlog unassigned")
    )
    assert.are.same(
      { scope_mode = "global", tags = { "feedback", "todo" } },
      Organize.parse_capture_args("global #todo #feedback #todo")
    )
    assert.are.same({ "alpha", "beta-1" }, Organize.parse_tag_input(" #Beta-1, alpha, alpha "))
    assert.is_nil((Organize.parse_inbox_args("global unassigned")))
    assert.is_nil((Organize.parse_inbox_args("#bad!tag")))
  end)

  it(
    "switches scopes/tags, edits tags, moves threads, inherits view defaults on n, and enforces delivery rules",
    function()
      local sync_calls, organize_calls, create_calls, send_calls = {}, {}, {}, {}
      local threads = {
        wt = {
          id = "thread-wt",
          project_id = "proj-1",
          worktree_id = "wt-1",
          title = "Worktree item",
          status = "open",
          author_kind = "human",
          author_label = vim.NIL,
          seen_seq = 1,
          last_seq = 1,
          content_seq = 1,
          created_at = 1700000000000,
          tags = { "bug" },
          unread = false,
          unsent = true,
          delivery = vim.NIL,
        },
        unassigned = {
          id = "thread-backlog",
          project_id = "proj-1",
          worktree_id = vim.NIL,
          title = "Backlog item",
          status = "open",
          author_kind = "human",
          author_label = vim.NIL,
          seen_seq = 1,
          last_seq = 1,
          content_seq = 1,
          created_at = 1700000001000,
          tags = { "backlog" },
          unread = false,
          unsent = true,
          delivery = vim.NIL,
        },
        sibling = {
          id = "thread-sibling",
          project_id = "proj-1",
          worktree_id = "wt-2",
          title = "Sibling item",
          status = "open",
          author_kind = "human",
          author_label = vim.NIL,
          seen_seq = 1,
          last_seq = 1,
          content_seq = 1,
          created_at = 1700000002000,
          tags = {},
          unread = false,
          unsent = true,
          delivery = vim.NIL,
        },
        global = {
          id = "thread-global",
          project_id = vim.NIL,
          worktree_id = vim.NIL,
          title = "Global idea",
          status = "open",
          author_kind = "human",
          author_label = vim.NIL,
          seen_seq = 1,
          last_seq = 1,
          content_seq = 1,
          created_at = 1700000003000,
          tags = { "ideas" },
          unread = false,
          unsent = true,
          delivery = vim.NIL,
        },
      }

      CLI.scope = function(project, done)
        vim.schedule(function()
          done({
            project = project,
            directory = CLI.directory(),
            checkout = { repo_key = "repo-1", worktree_key = "wk-1", name = "Demo", worktree_name = "main" },
          })
        end)
      end
      CLI.agent = function(subcommand, _, _, _, done)
        if subcommand == "status" and done then
          vim.schedule(function()
            done({ state = "attached", transport = "pi-native", session = "pi-sess-1", agent = { id = "pi-1" } })
          end)
        elseif done then
          vim.schedule(function()
            done({ ok = true })
          end)
        end
      end

      Executor.call = function(tool, input, done)
        local result
        if tool == "inbox.sync" then
          sync_calls[#sync_calls + 1] = input
          local list = {}
          for _, row in pairs(threads) do
            local match_scope = (input.scope == "all")
              or (input.scope == "global" and row.project_id == vim.NIL)
              or (input.scope == "project" and input.unassigned_only and row.project_id == "proj-1" and row.worktree_id == vim.NIL)
              or (input.scope == "project" and not input.unassigned_only and row.project_id == "proj-1")
              or (input.scope == "worktree" and row.worktree_id == "wt-1")
            local match_tag = not input.tag or vim.tbl_contains(row.tags, input.tag)
            if match_scope and match_tag then
              list[#list + 1] = row
            end
          end
          table.sort(list, function(a, b)
            return a.id < b.id
          end)
          result = {
            unchanged = false,
            cursor = 10,
            project = (input.scope == "project" or input.scope == "worktree")
                and { id = "proj-1", repo_key = "repo-1", name = "Demo", created_at = 1 }
              or nil,
            worktree = (input.scope == "worktree" or input.worktree_key == "wk-1")
                and { id = "wt-1", project_id = "proj-1", worktree_key = "wk-1", name = "main", created_at = 1 }
              or nil,
            projects = input.scope == "all" and {
              { id = "proj-1", repo_key = "repo-1", name = "Demo", created_at = 1 },
              { id = "proj-2", repo_key = "repo-2", name = "Other", created_at = 1 },
            } or nil,
            worktrees = (input.scope == "project" or input.scope == "all")
                and {
                  { id = "wt-1", project_id = "proj-1", worktree_key = "wk-1", name = "main", created_at = 1 },
                  { id = "wt-2", project_id = "proj-1", worktree_key = "wk-2", name = "feat", created_at = 1 },
                  { id = "wt-3", project_id = "proj-2", worktree_key = "wk-3", name = "main", created_at = 1 },
                }
              or nil,
            tags = { "backlog", "bug", "ideas" },
            threads = list,
            next = vim.NIL,
          }
        elseif tool == "inbox.thread" then
          local row = nil
          for _, item in pairs(threads) do
            if item.id == input.thread_id then
              row = item
            end
          end
          result = {
            thread = row,
            messages = {
              {
                id = "m1",
                thread_id = input.thread_id,
                seq = 1,
                author_kind = "human",
                author_label = vim.NIL,
                body = row.title,
                created_at = 1700000000000,
              },
            },
            captures = {},
            snapshot = 1,
          }
        elseif tool == "inbox.locations" then
          result = { items = {}, cursor = 0, has_more = false, snapshot = 10 }
        elseif tool == "threads.organize" then
          organize_calls[#organize_calls + 1] = input
          local target
          for _, item in pairs(threads) do
            if item.id == input.thread_id then
              target = item
            end
          end
          if input.tags then
            target.tags = input.tags
          end
          if input.global then
            target.project_id, target.worktree_id = vim.NIL, vim.NIL
          elseif input.project_only then
            target.project_id, target.worktree_id = "proj-1", vim.NIL
          elseif input.project_id then
            target.project_id = input.project_id
            target.worktree_id = input.worktree_id or vim.NIL
          elseif input.checkout then
            target.project_id, target.worktree_id = "proj-1", "wt-1"
          end
          result = { thread = target, cursor = 11 }
        elseif tool == "threads.create" then
          create_calls[#create_calls + 1] = input
          result = {
            thread = {
              id = "thread-new",
              project_id = input.global and vim.NIL or "proj-1",
              worktree_id = (input.global or input.project_only) and vim.NIL or "wt-1",
              title = input.title,
              status = "draft",
              author_kind = "human",
              author_label = vim.NIL,
              seen_seq = 1,
              last_seq = 1,
              content_seq = 1,
              created_at = 1700000004000,
              tags = input.tags or {},
              unread = false,
              unsent = false,
              delivery = vim.NIL,
            },
            message_id = "m-new",
            capture_ids = {},
            project_id = input.global and vim.NIL or "proj-1",
            worktree_id = (input.global or input.project_only) and vim.NIL or "wt-1",
            cursor = 12,
          }
        elseif tool == "deliveries.send" then
          send_calls[#send_calls + 1] = input
          result = {
            items = {
              {
                thread_id = input.thread_id or "thread-wt",
                delivery_id = "del-1",
                generation = 1,
                state = "sent",
                mode = "queue",
                target_session = "pi-sess-1",
              },
            },
            skipped_thread_ids = {},
            cursor = 13,
          }
        else
          error("Unexpected tool " .. tool)
        end
        vim.schedule(function()
          done(result)
        end)
      end

      -- Open unassigned #backlog via :Commentry inbox command.
      vim.cmd("Commentry inbox unassigned #backlog")
      local list_buf = vim.fn.bufnr("commentry://inbox")
      assert.is_true(vim.wait(2000, function()
        local lines = vim.api.nvim_buf_get_lines(list_buf, 0, -1, false)
        return #sync_calls > 0 and table.concat(lines, "\n"):find("Backlog item", 1, true) ~= nil
      end))
      assert.are.same("project", sync_calls[1].scope)
      assert.is_true(sync_calls[1].unassigned_only)
      assert.are.same("backlog", sync_calls[1].tag)

      -- Pressing s on unassigned thread sends explicit thread_id and expected scope cleanly.
      key(list_buf, "s")
      assert.is_true(
        vim.wait(2000, function()
          return #send_calls == 1
        end),
        "send_calls=" .. #send_calls .. " warnings=" .. vim.inspect(warnings)
      )
      assert.are.same("thread-backlog", send_calls[1].thread_id)
      assert.are.same("project", send_calls[1].scope)
      assert.is_true(send_calls[1].unassigned_only)

      -- Pressing gs stays strictly worktree-scoped even when viewing unassigned/global.
      key(list_buf, "gs")
      assert.is_true(vim.wait(2000, function()
        return #send_calls == 2
      end))
      assert.are.same("worktree", send_calls[2].scope)
      assert.is_nil(send_calls[2].unassigned_only)

      -- Pressing T edits selected thread tags.
      vim.ui.input = function(_, cb)
        cb("#urgent, backlog")
      end
      key(list_buf, "T")
      assert.is_true(vim.wait(2000, function()
        return #organize_calls == 1
      end))
      assert.are.same({ "backlog", "urgent" }, organize_calls[1].tags)

      -- Pressing n inside unassigned #backlog inherits scope_mode=unassigned and tags={ "backlog" }, and <C-p> cycles to global.
      local popup = require("commentry.inbox").new_thread()
      assert.is_truthy(popup)
      vim.cmd.stopinsert()
      vim.api.nvim_buf_set_lines(popup.bufnr, 0, -1, false, { "New captured idea" })
      key(popup.bufnr, "<C-p>")
      key(popup.bufnr, "<C-s>")
      assert.is_true(vim.wait(2000, function()
        return #create_calls == 1
      end))
      assert.is_true(create_calls[1].global)
      assert.are.same({ "backlog" }, create_calls[1].tags)

      -- Switch scope (v) to "all" and clear tag filter (t), then verify sibling worktree thread blocks s while global allows s.
      vim.ui.select = function(items, _, cb)
        for _, item in ipairs(items) do
          if item.mode == "all" then
            return cb(item)
          end
        end
        cb(items[1])
      end
      key(list_buf, "v")
      assert.is_true(vim.wait(2000, function()
        return sync_calls[#sync_calls].scope == "all"
      end))

      key(list_buf, "t")
      assert.is_true(vim.wait(2000, function()
        local lines = vim.api.nvim_buf_get_lines(list_buf, 0, -1, false)
        return sync_calls[#sync_calls].tag == nil and #lines == 4
      end))

      -- Select global thread (row 2) and send with s (passes expected global scope).
      local list_win = vim.fn.bufwinid(list_buf)
      vim.api.nvim_win_set_cursor(list_win, { 2, 0 })
      key(list_buf, "s")
      assert.is_true(vim.wait(2000, function()
        return #send_calls == 3
      end))
      assert.are.same("thread-global", send_calls[3].thread_id)
      assert.are.same("global", send_calls[3].scope)

      -- Verify v is bound on list_buf only (preserving Visual mode in source_buf) and gy copies Global for global threads.
      local source_buf = vim.fn.bufnr("commentry://source")
      local list_map = vim.api.nvim_buf_call(list_buf, function()
        return vim.fn.maparg("v", "n", false, true)
      end)
      local source_map = vim.api.nvim_buf_call(source_buf, function()
        return vim.fn.maparg("v", "n", false, true)
      end)
      assert.is_truthy(list_map.callback)
      assert.are.same({}, source_map)
      if vim.fn.has("clipboard") == 1 then
        key(list_buf, "gy")
        assert.is_truthy(vim.fn.getreg("+"):find("Project: Global", 1, true))
      end

      -- Select sibling worktree thread (row 3) and verify s warns without calling deliveries.send.
      vim.api.nvim_win_set_cursor(list_win, { 3, 0 })
      local prev_warnings = #warnings
      key(list_buf, "s")
      assert.are.same(3, #send_calls)
      assert.is_true(#warnings > prev_warnings)

      -- Move global thread (row 2) to Project: Other -> Worktree: main via M.
      vim.api.nvim_win_set_cursor(list_win, { 2, 0 })
      local step = 0
      vim.ui.select = function(items, _, cb)
        step = step + 1
        if step == 1 then
          for _, item in ipairs(items) do
            if item.remote then
              return cb(item)
            end
          end
        elseif step == 2 then
          for _, item in ipairs(items) do
            if item.id == "proj-2" then
              return cb(item)
            end
          end
        elseif step == 3 then
          for _, item in ipairs(items) do
            if item.patch and item.patch.worktree_id == "wt-3" then
              return cb(item)
            end
          end
        end
        cb(nil)
      end
      key(list_buf, "M")
      assert.is_true(vim.wait(2000, function()
        return #organize_calls == 2
      end))
      assert.are.same({
        key = organize_calls[2].key,
        thread_id = "thread-global",
        project_id = "proj-2",
        worktree_id = "wt-3",
      }, organize_calls[2])
    end
  )

  it("discards stale in-flight sync responses after switching scope", function()
    local pending_syncs = {}
    CLI.scope = function(project, done)
      vim.schedule(function()
        done({
          project = project,
          directory = CLI.directory(),
          checkout = { repo_key = "repo-1", worktree_key = "wk-1", name = "Demo", worktree_name = "main" },
        })
      end)
    end
    Executor.call = function(tool, input, done)
      if tool == "inbox.sync" then
        pending_syncs[#pending_syncs + 1] = { input = input, done = done }
      elseif tool == "inbox.locations" then
        vim.schedule(function()
          done({ items = {}, cursor = 0, has_more = false, snapshot = 1 })
        end)
      elseif tool == "inbox.thread" then
        vim.schedule(function()
          done({
            thread = {
              id = input.thread_id,
              project_id = "proj-1",
              worktree_id = "wt-1",
              title = "Worktree only",
              status = "open",
              author_kind = "human",
              author_label = vim.NIL,
              seen_seq = 1,
              last_seq = 1,
              content_seq = 1,
              created_at = 1,
              tags = {},
              unread = false,
              unsent = true,
              delivery = vim.NIL,
            },
            messages = {
              {
                id = "m1",
                thread_id = input.thread_id,
                seq = 1,
                author_kind = "human",
                author_label = vim.NIL,
                body = "Worktree only",
                created_at = 1,
              },
            },
            captures = {},
            snapshot = 1,
          })
        end)
      end
    end

    vim.cmd("Commentry inbox all")
    assert.is_true(vim.wait(2000, function()
      return #pending_syncs == 1
    end))
    local stale_all = pending_syncs[1]
    assert.are.same("all", stale_all.input.scope)

    -- Switch scope via v while the "all" sync is still in flight.
    local list_buf = vim.fn.bufnr("commentry://inbox")
    vim.ui.select = function(items, _, cb)
      for _, item in ipairs(items) do
        if item.mode == "worktree" then
          return cb(item)
        end
      end
      cb(items[1])
    end
    key(list_buf, "v")

    -- Deliver the stale "all" response; it must NOT populate view.threads with sibling/global rows.
    stale_all.done({
      unchanged = false,
      cursor = 5,
      projects = { { id = "proj-1", repo_key = "repo-1", name = "Demo", created_at = 1 } },
      worktrees = { { id = "wt-1", project_id = "proj-1", worktree_key = "wk-1", name = "main", created_at = 1 } },
      tags = {},
      threads = {
        {
          id = "thread-stale-global",
          project_id = vim.NIL,
          worktree_id = vim.NIL,
          title = "Stale global thread",
          status = "open",
          author_kind = "human",
          author_label = vim.NIL,
          seen_seq = 1,
          last_seq = 1,
          content_seq = 1,
          created_at = 1,
          tags = {},
          unread = false,
          unsent = false,
          delivery = vim.NIL,
        },
      },
      next = vim.NIL,
    })

    assert.is_true(vim.wait(2000, function()
      return #pending_syncs == 2
    end))
    assert.are.same("worktree", pending_syncs[2].input.scope)
    pending_syncs[2].done({
      unchanged = false,
      cursor = 6,
      project = { id = "proj-1", repo_key = "repo-1", name = "Demo", created_at = 1 },
      worktree = { id = "wt-1", project_id = "proj-1", worktree_key = "wk-1", name = "main", created_at = 1 },
      tags = {},
      threads = {
        {
          id = "thread-wt-only",
          project_id = "proj-1",
          worktree_id = "wt-1",
          title = "Worktree only",
          status = "open",
          author_kind = "human",
          author_label = vim.NIL,
          seen_seq = 1,
          last_seq = 1,
          content_seq = 1,
          created_at = 1,
          tags = {},
          unread = false,
          unsent = true,
          delivery = vim.NIL,
        },
      },
      next = vim.NIL,
    })
    assert.is_true(vim.wait(2000, function()
      local text = table.concat(vim.api.nvim_buf_get_lines(list_buf, 0, -1, false), "\n")
      return text:find("Worktree only", 1, true) ~= nil
    end))
    local final_text = table.concat(vim.api.nvim_buf_get_lines(list_buf, 0, -1, false), "\n")
    assert.is_nil(final_text:find("Stale global thread", 1, true))
  end)

  it("snapshots composer destination scope on submit and rotates retry key when scope changes", function()
    local create_calls = {}
    local scope_calls = {}
    CLI.scope = function(project, done)
      scope_calls[#scope_calls + 1] = { project = project, done = done }
    end
    Executor.call = function(tool, input, done)
      if tool == "threads.create" then
        create_calls[#create_calls + 1] = input
        vim.schedule(function()
          if #create_calls == 1 then
            done(nil, "Response lost")
          else
            done({
              thread = {
                id = "thread-retried",
                project_id = "proj-1",
                worktree_id = vim.NIL,
                title = input.title,
                status = "draft",
                author_kind = "human",
                author_label = vim.NIL,
                seen_seq = 1,
                last_seq = 1,
                content_seq = 1,
                created_at = 1,
                tags = {},
                unread = false,
                unsent = false,
                delivery = vim.NIL,
              },
              message_id = "m1",
              capture_ids = {},
              project_id = "proj-1",
              worktree_id = vim.NIL,
              cursor = 1,
            })
          end
        end)
      end
    end

    local popup = require("commentry.inbox").new_thread()
    assert.is_truthy(popup)
    vim.cmd.stopinsert()
    vim.api.nvim_buf_set_lines(popup.bufnr, 0, -1, false, { "Retry with different scope" })

    -- Submit in default "worktree" scope; while resolve_scope is pending, <C-p> must be ignored.
    key(popup.bufnr, "<C-s>")
    assert.is_true(vim.wait(1000, function()
      return #scope_calls == 1
    end))
    key(popup.bufnr, "<C-p>")
    scope_calls[1].done({
      project = checkout,
      directory = CLI.directory(),
      checkout = { repo_key = "repo-1", worktree_key = "wk-1", name = "Demo", worktree_name = "main" },
    })
    assert.is_true(vim.wait(2000, function()
      return #create_calls == 1 and vim.bo[popup.bufnr].modifiable
    end))
    assert.is_nil(create_calls[1].project_only)
    assert.is_nil(create_calls[1].global)

    -- After failed save, cycle scope via <C-p> to "unassigned" and retry with the same body -> must use a new key.
    key(popup.bufnr, "<C-p>")
    key(popup.bufnr, "<C-s>")
    assert.is_true(vim.wait(1000, function()
      return #scope_calls == 2
    end))
    scope_calls[2].done({
      project = checkout,
      directory = CLI.directory(),
      checkout = { repo_key = "repo-1", worktree_key = "wk-1", name = "Demo", worktree_name = "main" },
    })
    assert.is_true(vim.wait(2000, function()
      return #create_calls == 2
    end))
    assert.is_true(create_calls[2].project_only)
    assert.are_not.same(create_calls[1].key, create_calls[2].key)
  end)
end)
