local M = {}

local function newlines(text)
  local _, count = text:gsub("\n", "")
  return count
end

function M.capture(source)
  if not source or not source.lines or #source.lines == 0 then
    return nil
  end
  local data = table.concat(source.lines, "\n") .. "\n"
  local git = source.git or {}
  local origin = source.origin
  local first_line = source.excerpt_first or 1
  local start, finish
  if source.kind == "file" then
    local index = source.first - first_line + 1
    local last = source.last - first_line + 1
    start, finish = 0, 0
    for i = 1, last do
      local size = vim.fn.strchars(source.lines[i]) + 1
      if i < index then
        start = start + size
      end
      finish = finish + size
    end
  end
  return {
    name = source.path or "Captured text",
    media_type = "text/plain",
    encoding = "text",
    data = data,
    path = source.path,
    revision = git.revision or git.head,
    first_line = source.path and first_line or nil,
    side = (origin == "diffview:a" or origin == "diffview:left") and "old"
      or (origin == "diffview:b" or origin == "diffview:right") and "new"
      or nil,
    capture = {
      origin = origin,
      filetype = source.filetype ~= "" and source.filetype or nil,
      modified = source.modified,
      git = next(git) and git or nil,
    },
  },
    start,
    finish
end

local function data(item)
  if item.version and item.version.encoding == "text" then
    return item.version.data
  end
  return item.message and item.message.body or nil
end

function M.excerpt(item)
  local text = item and data(item)
  if not text then
    return nil
  end
  local start, finish = item.anchor.start, item.anchor["end"]
  if type(start) == "number" and type(finish) == "number" then
    return vim.fn.strcharpart(text, start, finish - start)
  end
  return text
end

function M.source(item)
  local text = item and data(item)
  if not text then
    return nil
  end
  local version = item.version or {}
  local capture = version.capture or {}
  local lines = text == "" and {} or vim.split((text:gsub("\n$", "")), "\n", { plain = true })
  local origin = capture.origin
    or (version.side == "old" and "diffview:left" or version.side == "new" and "diffview:right" or nil)
  local path = type(version.path) == "string" and version.path or nil
  if not path or #lines == 0 then
    return { kind = "text", lines = lines, origin = origin }
  end
  local first_line = type(version.first_line) == "number" and version.first_line or 1
  local first, last = first_line, first_line + #lines - 1
  if type(item.anchor.start) == "number" then
    first = first_line + newlines(vim.fn.strcharpart(text, 0, item.anchor.start))
    local selected = M.excerpt(item)
    last = first + newlines((selected:gsub("\n$", "")))
  end
  local git = vim.deepcopy(capture.git or {})
  if not git.revision and type(version.revision) == "string" then
    git.revision = version.revision
  end
  return {
    kind = "file",
    path = path,
    lines = lines,
    first = first,
    last = last,
    excerpt_first = first_line ~= 1 and first_line or nil,
    filetype = capture.filetype,
    modified = capture.modified,
    origin = origin,
    git = git,
  }
end

function M.detail(result)
  local evidence = {}
  for _, item in ipairs(result.evidence or {}) do
    evidence[item.anchor.id] = item
  end
  local source, attachments, comparisons = nil, {}, {}
  for _, item in ipairs(result.anchors or {}) do
    local anchor = evidence[item.anchor_id]
    local snapshot = M.source(anchor)
    if snapshot then
      if not source then
        source = snapshot
      elseif snapshot.kind == "file" then
        attachments[#attachments + 1] = { id = item.anchor_id, label = anchor.version.name, source = snapshot }
      end
    end
  end
  for _, comparison in ipairs(result.comparisons or {}) do
    local before, after = M.excerpt(evidence[comparison.before_id]), M.excerpt(evidence[comparison.after_id])
    if before ~= nil and after ~= nil then
      comparisons[#comparisons + 1] = {
        id = comparison.id,
        label = comparison.label,
        before = before,
        after = after,
        at = "",
        author = "Participant",
      }
    end
  end
  return {
    source = source or { kind = "text", lines = {}, origin = "general" },
    attachments = attachments,
    comparisons = comparisons,
  }
end

return M
