-- Resolve immutable Git objects locally. A missing object must not cause a
-- fetch or substitute the current working tree for a captured version.
local M = {}

local function read(project, args)
  if not project then
    return nil
  end
  local argv = vim.list_extend({ "git", "-C", project }, args)
  local result = vim
    .system(argv, {
      text = true,
      env = { GIT_NO_LAZY_FETCH = "1", GIT_NO_REPLACE_OBJECTS = "1", GIT_ALLOW_PROTOCOL = "" },
    })
    :wait()
  return result.code == 0 and result.stdout or nil
end

function M.value(project, args)
  local result = read(project, args)
  return result and vim.trim(result) or nil
end

local function oid(value)
  return type(value) == "string" and (#value == 40 or #value == 64) and value:match("^[%x]+$")
end

function M.lines(project, blob)
  if not oid(blob) then
    return nil
  end
  local content = read(project, { "cat-file", "blob", blob })
  return content and vim.split((content:gsub("\n$", "")), "\n", { plain = true }) or nil
end

local function repository(project)
  local url = read(project, { "config", "--get", "remote.origin.url" })
  if not url then
    return nil
  end
  url = vim.trim(url)
  local scheme, host, path = url:match("^(%w+)://([^/]+)/(.+)$")
  if scheme and not vim.tbl_contains({ "https", "http", "ssh", "git" }, scheme) then
    return nil
  end
  if not scheme then
    host, path = url:match("^([^/:]+):([^/].*)$")
  end
  if not host then
    return nil
  end
  -- Store a repository identity, not a URL that could contain credentials.
  host = host:gsub("^.*@", "")
  path = path:match("^[^?#]+")
  if not host:match("^[%w.:_-]+$") or not path or path:find("[%c\\]") or #host + #path > 512 then
    return nil
  end
  return host .. "/" .. path
end

function M.capture(project, source, known_repository)
  local git = source.git or {}
  local result = {}
  if next(git) then
    if known_repository == nil then
      result.repository = repository(project)
    else
      result.repository = known_repository or nil
    end
  end
  if not source.path or source.excerpt_first or not vim.deep_equal(M.lines(project, git.blob), source.lines) then
    return result
  end
  result.exact_blob = git.blob
  -- In Diffview a stage blob does not necessarily belong to HEAD. `HEAD:path`
  -- is the candidate only for a capture from a normal file buffer.
  local commit = git.revision or (not source.origin and git.head)
  result.exact_commit = oid(commit) or nil
  return result
end

return M
