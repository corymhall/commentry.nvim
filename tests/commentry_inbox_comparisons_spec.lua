local Render = require("commentry.inbox.render")
local Source = require("commentry.inbox.source")

describe("file excerpts", function()
  it("tracks a high-line selection through insertions and refuses changed or ambiguous code", function()
    local directory = vim.fn.tempname()
    vim.fn.mkdir(directory, "p")
    directory = (vim.uv or vim.loop).fs_realpath(directory)
    local path = directory .. "/large.lua"
    local lines = {}
    for i = 1, 1200 do
      lines[i] = "-- line " .. i
    end
    lines[1000], lines[1001], lines[1002] = "-- before selection", "return workers", "-- after selection"
    vim.fn.writefile(lines, path)
    local thread = {
      project = directory,
      source = {
        kind = "file",
        path = "large.lua",
        first = 1001,
        last = 1001,
        excerpt_first = 1000,
        lines = { lines[1000], lines[1001], lines[1002] },
        filetype = "lua",
      },
      patches = {},
    }
    local ok, err = pcall(function()
      table.insert(lines, 1, "-- inserted above")
      vim.fn.writefile(lines, path)
      assert.are.same(1002, Source.locate(thread).first)
      local comparison = Source.compare(thread, "since", 4)
      assert.are.same(1001, comparison.current_first)
      assert.are.same(1002, comparison.current_source.first)
      assert.is_nil(comparison.current_source.excerpt_first)
      assert.is_false(comparison.outdated)
      assert.are.same({ "-- before selection", "return workers", "-- after selection" }, comparison.lines)
      lines[1002] = "return other_workers"
      vim.fn.writefile(lines, path)
      assert.is_nil(Source.locate(thread))
      local uncertain = Source.compare(thread, "since", 4)
      assert.is_true(uncertain.outdated)
      assert.is_true(uncertain.unlocated)
      assert.is_nil(uncertain.current_source)
      assert.are.same("return workers", uncertain.lines[2])
      local sections = Source.sections(thread)
      assert.are.same(1000, sections[1].comparison.first)
      lines[1002] = "return workers"
      vim.list_extend(lines, thread.source.lines)
      vim.fn.writefile(lines, path)
      assert.is_nil(Source.locate(thread))
    end)
    vim.fn.delete(directory, "rf")
    assert.is_true(ok, tostring(err))
  end)
end)

describe("inbox diff captures", function()
  it("renders attached diff captures with labels and independent line numbers", function()
    local thread = { title = "Review these changes", source = { kind = "text", lines = {} }, patches = {} }
    for index = 1, 5 do
      thread.patches[index] = {
        id = "patch-" .. index,
        label = "File " .. index,
        patch = ("--- a/file%d.lua\n+++ b/file%d.lua\n@@ -1 +1 @@\n-old %d\n+new %d\n"):format(
          index,
          index,
          index,
          index
        ),
      }
    end
    local sections = Source.sections(thread)
    local buf = vim.api.nvim_create_buf(false, true)
    local ok, err = pcall(function()
      Render.highlights()
      Render.source({ source_buf = buf }, thread, sections)
      local contents = vim.api.nvim_buf_get_lines(buf, 0, -1, false)
      local text = table.concat(contents, "\n")
      assert.is_true(text:find("File 1\n", 1, true) < text:find("File 5", 1, true))
      for index = 1, 5 do
        assert.is_truthy(text:find("File " .. index, 1, true))
        assert.is_truthy(text:find("-old " .. index .. "\n+new " .. index, 1, true))
      end
      local added = 0
      local ns = vim.api.nvim_get_namespaces()["commentry.inbox.ui"]
      for _, mark in ipairs(vim.api.nvim_buf_get_extmarks(buf, ns, 0, -1, { details = true })) do
        local row, detail = mark[2], mark[4]
        if contents[row + 1]:sub(1, 5) == "+new " and detail.virt_text then
          added = added + 1
          assert.is_truthy(detail.virt_text[1][1]:find("1", 1, true))
        end
      end
      assert.are.same(5, added)
    end)
    vim.api.nvim_buf_delete(buf, { force = true })
    assert.is_true(ok, tostring(err))
  end)

  it("folds an earlier agent message when a newer one exists", function()
    local buf = vim.api.nvim_create_buf(false, true)
    local win = vim.api.nvim_get_current_win()
    local previous = vim.api.nvim_win_get_buf(win)
    vim.api.nvim_win_set_buf(win, buf)
    local thread = {
      id = "revised-review-presentation",
      title = "References appear as literal markup",
      messages = {
        {
          author = "Agent",
          at = "2026-10-20T10:00:00Z",
          body = "Old confusing explanation\nwith implementation details",
        },
        { author = "You", at = "2026-10-20T10:01:00Z", body = "Does this affect Java?" },
        { author = "Agent", at = "2026-10-20T10:02:00Z", body = "Yes, Java uses the same converted references." },
      },
    }
    local ok, err = pcall(function()
      local view = { thread_buf = buf, thread_win = win, outdated = {} }
      Render.conversation(view, thread)
      local contents = table.concat(vim.api.nvim_buf_get_lines(buf, 0, -1, false), "\n")
      assert.is_truthy(contents:find("Old confusing explanation", 1, true))
      local original = view.message_presentation.messages[1]
      assert.are.same(original.first, vim.fn.foldclosed(original.first))
      local reply = assert(contents:find("Does this affect Java?", 1, true))
      assert.is_true(reply < assert(contents:find("Reply /", 1, true)))
      table.remove(thread.messages)
      Render.conversation(view, thread)
      for row, line in ipairs(vim.api.nvim_buf_get_lines(buf, 0, -1, false)) do
        if line == "Old confusing explanation" then
          assert.are.same(-1, vim.fn.foldclosed(row))
        end
      end
    end)
    vim.api.nvim_win_set_buf(
      win,
      vim.api.nvim_buf_is_valid(previous) and previous or vim.api.nvim_create_buf(false, true)
    )
    vim.api.nvim_buf_delete(buf, { force = true })
    assert.is_true(ok, tostring(err))
  end)
end)
