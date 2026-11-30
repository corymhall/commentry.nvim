describe("documentation validation", function()
  local root
  local fixture
  local readme
  local help

  before_each(function()
    root = vim.fn.getcwd()
    fixture = vim.fn.tempname()
    vim.fn.mkdir(fixture .. "/doc", "p")
    readme = vim.fn.readfile(root .. "/README.md")
    help = vim.fn.readfile(root .. "/doc/commentry.txt")
    vim.fn.writefile(readme, fixture .. "/README.md")
    vim.fn.writefile(help, fixture .. "/doc/commentry.txt")
    vim.cmd.cd(vim.fn.fnameescape(fixture))
  end)

  after_each(function()
    vim.cmd.cd(vim.fn.fnameescape(root))
    vim.fn.delete(fixture, "rf")
  end)

  it("accepts a README without the full help reference", function()
    vim.fn.writefile({ ":Commentry inbox", ":help commentry", "executor login" }, "README.md")
    assert.has_no.errors(function()
      require("commentry.docs").check()
    end)
  end)

  it("rejects a missing public command in help", function()
    local content = table.concat(help, "\n"):gsub(":Commentry diagnostics", "diagnostics")
    vim.fn.writefile(vim.split(content, "\n", { plain = true }), "doc/commentry.txt")
    assert.has_error(function()
      require("commentry.docs").check()
    end, 'commentry docs validation failed:\n- doc/commentry.txt is missing ":Commentry diagnostics"')
  end)
end)
