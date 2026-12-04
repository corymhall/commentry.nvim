describe("Commentry command entrypoint", function()
  it("opens the shared inbox and passes source ranges unchanged", function()
    local original = package.loaded["commentry.inbox"]
    local scope, open_opts, range, comment_target, new_target
    package.loaded["commentry.inbox"] = {
      open = function(value, opts)
        scope, open_opts = value, opts
      end,
      comment = function(args, target)
        range, comment_target = args, target
      end,
      new_thread = function(_, _, _, target)
        new_target = target
      end,
    }
    local ok, err = pcall(function()
      local commands = require("commentry.commands")
      commands.cmd({ args = "inbox unread" })
      assert.are.same("unread", scope)
      assert.is_nil(open_opts)

      local args = { args = "comment", range = 2, line1 = 3, line2 = 7 }
      commands.cmd(args)
      assert.are.same(args, range)
      assert.is_nil(comment_target)

      commands.cmd({ args = "inbox #ideas" })
      assert.is_nil(scope)
      assert.are.same({ scope_mode = "all", tag = "ideas", whole = false }, open_opts)

      commands.cmd({ args = "inbox unassigned #backlog unread" })
      assert.are.same("unread", scope)
      assert.are.same({ scope_mode = "unassigned", tag = "backlog", whole = false }, open_opts)

      commands.cmd({ args = "inbox global" })
      assert.is_nil(scope)
      assert.are.same({ scope_mode = "global", whole = false }, open_opts)

      local scoped_comment = { args = "comment unassigned #backlog", range = 2, line1 = 1, line2 = 2 }
      commands.cmd(scoped_comment)
      assert.are.same(scoped_comment, range)
      assert.are.same({ scope_mode = "unassigned", tags = { "backlog" } }, comment_target)

      commands.cmd({ args = "new-thread global #ideas #todo" })
      assert.are.same({ scope_mode = "global", tags = { "ideas", "todo" } }, new_target)
    end)
    package.loaded["commentry.inbox"] = original
    assert.is_true(ok, tostring(err))
  end)
end)
