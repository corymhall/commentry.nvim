---@module 'luassert'
local Executor = require("commentry.executor")
local V2 = require("commentry.inbox.v2")

describe("v2 conversation inbox", function()
  local root, checkout, previous_cwd, previous_state, original_call, original_execute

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
    previous_cwd, previous_state, original_call = vim.fn.getcwd(), vim.env.XDG_STATE_HOME, Executor.call
    original_execute = Executor.execute
    vim.env.XDG_STATE_HOME = checkout .. "/state"
    vim.cmd.cd(vim.fn.fnameescape(checkout))
  end)

  after_each(function()
    Executor.call, Executor.execute = original_call, original_execute
    local buf = vim.fn.bufnr("commentry://inbox")
    if buf >= 0 then
      local win = vim.fn.bufwinid(buf)
      if win >= 0 then
        key(buf, "q")
      end
    end
    vim.cmd.cd(vim.fn.fnameescape(previous_cwd))
    vim.env.XDG_STATE_HOME = previous_state
    vim.fn.delete(root, "rf")
  end)

  it("restores an open thread from its saved cursor and acknowledges the displayed snapshot", function()
    local head, seen = 8, {}
    local polls, posts = {}, {}
    local function summary(at)
      return { id = "thread", title = "Shared conversation", project_id = "project", last_change = at, unread = true }
    end
    Executor.execute = function(program, done)
      local args = program:match("^const input = (.-);\n")
      assert(args)
      local input = vim.json.decode(args)
      assert.are.same("workspace", input.workspace)
      assert.are.same("project", input.project_id)
      if input.after then
        polls[#polls + 1] = input.after
      end
      local snapshot = head
      head = math.max(head, 9)
      vim.schedule(function()
        if input.after and input.after >= snapshot then
          done({ unchanged = true })
        else
          done({
            catalog = { items = { summary(snapshot) }, snapshot = snapshot },
            thread = summary(snapshot),
            history = { items = { { id = "a", actor_id = "other", body = "First page" } }, has_more = true, cursor = 5 },
            members = { items = { { id = "other", name = "Other client", kind = "person" } } },
          })
        end
      end)
    end
    Executor.call = function(tool, input, _, done)
      assert.are.same("workspace", input.workspace)
      local result
      if tool == "v2.threads.list" then
        assert.are.same("project", input.project_id)
        result = { items = { summary(head) }, snapshot = head }
      elseif tool == "v2.threads.locations" then
        result = { items = {} }
      elseif tool == "v2.messages.list" then
        assert.is_true(input.limit <= 25)
        assert.are.same(5, input.after)
        local items = { { id = "b", actor_id = "other", body = "Second page" } }
        if input.snapshot >= 9 then
          items[#items + 1] = { id = "c", actor_id = "other", body = "Reply from the other client" }
        end
        if input.snapshot >= 10 then
          items[#items + 1] = { id = "d", actor_id = "other", body = posts[1].body }
        end
        result = { items = items, has_more = false, cursor = input.snapshot }
      elseif tool == "v2.threads.seen" then
        seen[#seen + 1] = input.cursor
        result = { cursor = head + 1 }
      elseif tool == "v2.messages.post" then
        posts[#posts + 1] = input
        head = 10
        if #posts == 1 then
          return nil, "Response lost"
        end
        assert.are.same(posts[1], input)
        result = { id = "d", cursor = head }
      else
        error("Unexpected call " .. tool)
      end
      if done then
        vim.schedule(function()
          done(result)
        end)
        return
      end
      return result
    end

    vim.cmd("Commentry inbox bind workspace project")
    local scope = assert(V2.lookup(checkout))
    assert(V2.save_progress(checkout, scope, { thread_id = "thread", cursor = 3 }))
    vim.cmd("Commentry inbox")
    local bufnr = vim.fn.bufnr("commentry://thread")
    local function text()
      return table.concat(vim.api.nvim_buf_get_lines(bufnr, 0, -1, false), "\n")
    end
    assert.is_true(vim.wait(1000, function()
      return text():find("First page", 1, true) ~= nil
    end))
    assert.are.same({}, seen, "the inbox preview doesn't mark the restored conversation read")
    vim.api.nvim_set_current_win(vim.fn.bufwinid(bufnr))
    assert.is_true(vim.wait(1000, function()
      return #seen > 0
    end))
    assert.are.same({ 8 }, seen)
    assert.matches("First page", text())
    assert.matches("Second page", text())
    assert.is_nil(text():find("Reply from the other client", 1, true))
    assert.is_true(vim.wait(4000, function()
      return text():find("Reply from the other client", 1, true) ~= nil
    end))
    assert.are.same(3, polls[1])
    assert.are.same({ cursor = 9, thread_id = "thread" }, V2.progress(checkout, scope))

    key(vim.fn.bufnr("commentry://inbox"), "r")
    vim.cmd.stopinsert()
    assert.are.same(bufnr, vim.api.nvim_get_current_buf())
    assert.matches("Reply / :write save", text())
    vim.api.nvim_buf_set_lines(bufnr, -2, -1, false, { "Saved from the inline editor" })
    vim.cmd.write()
    assert.is_true(vim.bo[bufnr].modified)
    vim.cmd.write()
    assert.is_true(vim.wait(1000, function()
      return text():find("4 messages", 1, true) ~= nil
    end))
    assert.matches("Saved from the inline editor", text())
    assert.is_false(vim.bo[bufnr].modified)
    assert.are.same(2, #posts)
  end)
end)
