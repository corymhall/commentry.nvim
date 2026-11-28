#!/usr/bin/env -S nvim -l

assert(vim.env.COMMENTRY_TEST_EXECUTOR == "1", "Run mise run test_lua to use the isolated Executor fixture")

vim.env.LAZY_STDPATH = ".tests"
vim.env.LAZY_PATH = vim.fs.normalize("~/projects/lazy.nvim")

if vim.fn.isdirectory(vim.env.LAZY_PATH) == 1 then
  loadfile(vim.env.LAZY_PATH .. "/bootstrap.lua")()
else
  load(vim.fn.system("curl -s https://raw.githubusercontent.com/folke/lazy.nvim/main/bootstrap.lua"), "bootstrap.lua")()
end

require("lazy.minit").setup({
  spec = {
    {
      dir = vim.uv.cwd(),
      opts = {},
      dependencies = { { "MunifTanjim/nui.nvim", commit = "10fc361835c856ba4233ef5ea135b919bf3dce97" } },
    },
    -- { "nvim-lua/plenary.nvim" },
  },
})

-- require("plenary.busted")
