---@module 'luassert'
local Api = require("commentry.inbox.api")
local Executor = require("commentry.executor")

describe("conversation inbox", function()
  local root, checkout, previous_cwd, previous_state, previous_dir, original_call

  local function await(start)
    local done, value, failure = false, nil, nil
    start(function(res, err)
      done, value, failure = true, res, err
    end)
    assert.is_true(vim.wait(8000, function()
      return done
    end))
    return value, failure
  end

  local function key(buf, lhs)
    for _, mapping in ipairs(vim.api.nvim_buf_get_keymap(buf, "n")) do
      if mapping.lhs == lhs then
        return mapping.callback()
      end
    end
    error("Missing inbox mapping " .. lhs)
  end

  before_each(function()
    root = vim.fn.tempname()
    vim.fn.mkdir(root, "p")
    checkout = vim.uv.fs_realpath(root)
    previous_cwd, previous_state, previous_dir = vim.fn.getcwd(), vim.env.XDG_STATE_HOME, vim.env.COMMENTRY_INBOX_DIR
    original_call = Executor.call
    vim.env.XDG_STATE_HOME = checkout .. "/state"
    vim.env.COMMENTRY_INBOX_DIR = checkout .. "/state/commentry"
    Api.clear_scope()
    vim.cmd.cd(vim.fn.fnameescape(checkout))
  end)

  after_each(function()
    Executor.call = original_call
    local buf = vim.fn.bufnr("commentry://inbox")
    if buf >= 0 then
      local win = vim.fn.bufwinid(buf)
      if win >= 0 then
        key(buf, "q")
      end
    end
    Api.clear_scope()
    vim.cmd.cd(vim.fn.fnameescape(previous_cwd))
    vim.env.XDG_STATE_HOME = previous_state
    vim.env.COMMENTRY_INBOX_DIR = previous_dir
    vim.fn.delete(root, "rf")
  end)

  it(
    "restores an open thread from its saved cursor, acknowledges displayed seq, and retries inline reply idempotently",
    function()
      local head, seen = 8, {}
      local polls, posts = {}, {}
      local function summary(at)
        return {
          id = "thread-1",
          project_id = "proj-1",
          worktree_id = "wt-1",
          title = "Shared conversation",
          status = "open",
          author_kind = "agent",
          author_label = "pi",
          seen_seq = 0,
          last_seq = at,
          content_seq = at,
          created_at = 1700000000000,
          unread = true,
          unsent = false,
          delivery = vim.NIL,
        }
      end
      local function message_list(at)
        local list = {
          {
            id = "a",
            thread_id = "thread-1",
            seq = 4,
            author_kind = "agent",
            author_label = "pi",
            body = "First page",
            created_at = 1700000000000,
          },
          {
            id = "b",
            thread_id = "thread-1",
            seq = 8,
            author_kind = "agent",
            author_label = "pi",
            body = "Second page",
            created_at = 1700000001000,
          },
        }
        if at >= 9 then
          list[#list + 1] = {
            id = "c",
            thread_id = "thread-1",
            seq = 9,
            author_kind = "agent",
            author_label = "pi",
            body = "Reply from the other client",
            created_at = 1700000002000,
          }
        end
        if at >= 10 then
          list[#list + 1] = {
            id = "d",
            thread_id = "thread-1",
            seq = 10,
            author_kind = "human",
            author_label = vim.NIL,
            body = posts[1].body,
            created_at = 1700000003000,
          }
        end
        return list
      end

      local reply_done = 0
      Executor.call = function(tool, input, done)
        local result, failure
        if tool == "inbox.sync" then
          if input.after then
            polls[#polls + 1] = input.after
          end
          local snapshot = head
          if input.limit ~= 1 then
            head = math.max(head, 9)
          end
          if input.after and input.after >= snapshot then
            result = { unchanged = true, cursor = snapshot }
          else
            local row = summary(snapshot)
            result = {
              unchanged = false,
              cursor = snapshot,
              project = { id = "proj-1", name = "Demo" },
              worktree = { id = "wt-1", name = "main" },
              threads = { row },
              next = vim.NIL,
              thread = input.thread_id == "thread-1" and input.known_content_seq ~= snapshot and {
                summary = row,
                messages = message_list(snapshot),
                captures = {},
              } or nil,
            }
          end
        elseif tool == "inbox.locations" then
          result = { items = {}, cursor = 0, has_more = false, snapshot = head }
        elseif tool == "threads.read_state" then
          seen[#seen + 1] = input.seen_seq
          result = { thread = summary(head), cursor = head }
        elseif tool == "threads.reply" then
          posts[#posts + 1] = input
          head = 10
          if #posts == 1 then
            failure = "Response lost"
          else
            assert.are.same(posts[1], input)
            result =
              { message = { id = "d", body = input.body }, capture_ids = {}, thread = summary(head), cursor = head }
          end
        else
          error("Unexpected call " .. tool)
        end
        vim.schedule(function()
          done(result, failure)
          if tool == "threads.reply" then
            reply_done = reply_done + 1
          end
        end)
      end

      local scope = assert(await(function(done)
        Api.bind(checkout, { project_id = "proj-1" }, done)
      end))
      assert(Api.save_progress(checkout, scope, { thread_id = "thread-1", cursor = 3 }))
      vim.cmd("Commentry inbox")
      local bufnr = vim.fn.bufnr("commentry://thread")
      local function text()
        return table.concat(vim.api.nvim_buf_get_lines(bufnr, 0, -1, false), "\n")
      end
      assert.is_true(vim.wait(2000, function()
        return text():find("First page", 1, true) ~= nil
      end))
      assert.are.same({}, seen, "the inbox preview doesn't mark the restored conversation read")
      vim.api.nvim_set_current_win(vim.fn.bufwinid(bufnr))
      assert.is_true(vim.wait(2000, function()
        return #seen > 0
      end))
      assert.are.same({ 8 }, seen)
      assert.matches("First page", text())
      assert.matches("Second page", text())
      assert.is_nil(text():find("Reply from the other client", 1, true))
      assert.is_true(vim.wait(5000, function()
        return text():find("Reply from the other client", 1, true) ~= nil
      end))
      assert.are.same(3, polls[1])
      assert.are.same({ cursor = 9, thread_id = "thread-1" }, Api.progress(checkout, scope))

      key(vim.fn.bufnr("commentry://inbox"), "r")
      vim.cmd.stopinsert()
      assert.are.same(bufnr, vim.api.nvim_get_current_buf())
      assert.matches("Reply / :write save", text())
      vim.api.nvim_buf_set_lines(bufnr, -2, -1, false, { "Saved from the inline editor" })
      vim.cmd.write()
      assert.is_true(vim.wait(1000, function()
        return reply_done == 1
      end))
      assert.is_true(vim.bo[bufnr].modified)
      vim.cmd.write()
      assert.is_true(vim.wait(2000, function()
        return text():find("4 messages", 1, true) ~= nil
      end))
      assert.matches("Saved from the inline editor", text())
      assert.is_false(vim.bo[bufnr].modified)
      assert.are.same(2, #posts)
    end
  )
end)
