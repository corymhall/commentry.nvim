---@class commentry.config: commentry.Config
local M = {}
local Util = require("commentry.util")

M.ns = vim.api.nvim_create_namespace("commentry")
M.augroup = M.augroup or vim.api.nvim_create_augroup("commentry", { clear = true })

local defaults = {
  debug = false,
  global_keymaps = {
    add_comment = "<leader>cc",
    add_range_comment = "<leader>cc",
    edit_comment = "<leader>ce",
    new_thread = "<leader>cn",
    inbox = "<leader>ci",
    unread = "<leader>cu",
    all_projects = "<leader>ca",
    clipboard = "<leader>cp",
    open_diff = "<leader>cd",
  },
  keymaps = { add_comment = "mc", add_range_comment = "mc", list_comments = "ml" },
  diffview = {
    enabled = true,
    auto_attach = true,
    comment_cards = { max_width = 76, max_body_lines = 6, show_markers = true },
    comment_ranges = { enabled = true, line_highlight = true },
  },
  log = { level = "warn", sink = "notify", file = nil },
  diagnostics = { open_style = "split" },
  executor = { host = nil },
}

M.default_keymaps = vim.deepcopy(defaults.keymaps)

local enums = {
  ["log.level"] = { "error", "warn", "info", "debug" },
  ["log.sink"] = { "notify", "echo", "file" },
  ["diagnostics.open_style"] = { "split", "vsplit", "float" },
}
local nullable = { ["log.file"] = "string", ["executor.host"] = "string" }
local keymap_sections = { keymaps = true, global_keymaps = true }

local function warn_invalid(path, value, expected)
  Util.warn(("commentry setup: %s=%s is invalid; expected %s"):format(path, vim.inspect(value), expected))
end

local function valid_keymap(value)
  return type(value) == "string" and (value == "" or (not value:match("^%s*$") and not value:find("[\n\r]")))
end

local function normalize_table(provided, schema, prefix, is_keymap)
  local out = vim.deepcopy(schema)
  if type(provided) ~= "table" then
    return out
  end
  for key, value in pairs(provided) do
    local path = prefix .. tostring(key)
    local expected = schema[key]
    if expected == nil and nullable[path] == nil then
      Util.warn("commentry setup: unknown config key: " .. path)
    elseif nullable[path] then
      if path == "executor.host" then
        if type(value) ~= "string" then
          warn_invalid(path, value, "http(s)://host[:port] origin or nil")
        else
          local normalized = require("commentry.inbox.cli").normalize_origin(value)
          if normalized then
            out[key] = normalized
          else
            warn_invalid(path, value, "http(s)://host[:port] origin or nil")
          end
        end
      elseif type(value) == nullable[path] then
        out[key] = value
      else
        warn_invalid(path, value, nullable[path] .. "|nil")
      end
    elseif type(expected) == "table" and (not vim.islist(expected) or next(expected) == nil) then
      if type(value) ~= "table" then
        warn_invalid(path, value, "table")
      else
        out[key] = normalize_table(value, expected, path .. ".", keymap_sections[path])
      end
    elseif is_keymap then
      if valid_keymap(value) then
        out[key] = value
      else
        warn_invalid(path, value, 'string (use "" to disable)')
      end
    elseif type(value) ~= type(expected) then
      warn_invalid(path, value, type(expected))
    elseif enums[path] and not vim.tbl_contains(enums[path], value) then
      warn_invalid(path, value, "one of " .. table.concat(enums[path], "|"))
    else
      out[key] = value
    end
  end
  return out
end

local state_dir = vim.fn.stdpath("state") .. "/commentry"
local config = vim.deepcopy(defaults)

function M.state(name)
  return state_dir .. "/" .. name
end

function M.setup(opts)
  config = normalize_table(opts or {}, defaults, "", false)
  if vim.fn.exists(":Commentry") ~= 2 then
    vim.api.nvim_create_user_command("Commentry", function(args)
      require("commentry.commands").cmd(args)
    end, {
      range = true,
      nargs = "?",
      desc = "Commentry",
      complete = function(_, line)
        return require("commentry.commands").complete(line)
      end,
    })
  end
  vim.schedule(function()
    vim.fn.mkdir(state_dir, "p")
  end)
end

return setmetatable(M, {
  __index = function(_, key)
    return config[key]
  end,
})
