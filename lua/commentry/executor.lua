local M = {}

function M.executable()
  return vim.fn.exepath("executor")
end

function M.call(tool, input, done)
  input = input and next(input) and input or vim.empty_dict()
  return require("commentry.executor_client").request({ method = "call", tool = tool, input = input }, done)
end

return M
