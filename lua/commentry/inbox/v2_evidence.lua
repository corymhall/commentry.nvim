local M = {}

local artifact_limit = 256 * 1024
local excerpt_type = "text/plain; excerpt=1"
local patch_type = "text/x-diff"

local function newlines(text)
  local _, count = text:gsub("\n", "")
  return count
end

-- Byte limits apply to the artifact; anchor offsets count Unicode code points.
local function focus(lines, first, last)
  if not first or first < 1 or not last or last < first or last > #lines then
    return nil, "Invalid capture range"
  end
  local bytes = 0
  for i = first, last do
    bytes = bytes + #lines[i] + 1
    if bytes > artifact_limit then
      return nil, "Selected code exceeds the 256 KiB capture limit. Select a smaller range."
    end
  end
  local from, through = first, last
  for _ = 1, 16 do
    if from > 1 and bytes + #lines[from - 1] + 1 <= artifact_limit then
      from = from - 1
      bytes = bytes + #lines[from] + 1
    end
    if through < #lines and bytes + #lines[through + 1] + 1 <= artifact_limit then
      through = through + 1
      bytes = bytes + #lines[through] + 1
    end
  end
  return from, through
end

function M.capture(source, references)
  if not source or not source.lines or #source.lines == 0 then
    return nil
  end
  local git = vim.tbl_extend("force", source.git or {}, references or {})
  local origin = source.origin
  local first_line = source.excerpt_first or 1
  local start, finish, partial
  local from, through = 1, #source.lines
  if source.kind == "file" then
    local index, last = source.first - first_line + 1, source.last - first_line + 1
    from, through = focus(source.lines, index, last)
    if not from then
      return nil, nil, nil, through
    end
    partial = source.excerpt_first ~= nil or from > 1 or through < #source.lines
    start, finish = 0, 0
    for i = from, last do
      local size = vim.fn.strchars(source.lines[i]) + 1
      if i < index then
        start = start + size
      end
      finish = finish + size
    end
  end
  return {
    name = source.path or "Captured text",
    media_type = partial and excerpt_type or "text/plain",
    encoding = "text",
    data = table.concat(source.lines, "\n", from, through) .. "\n",
    path = source.path,
    revision = git.exact_commit or git.revision or (source.path and "working-tree" or nil),
    first_line = source.path and (first_line + from - 1) or nil,
    side = (origin == "diffview:a" or origin == "diffview:left") and "old"
      or (origin == "diffview:b" or origin == "diffview:right") and "new"
      or nil,
    capture = vim.tbl_extend("force", vim.empty_dict(), {
      origin = origin,
      filetype = source.filetype ~= "" and source.filetype or nil,
      modified = source.modified,
      git = next(git) and git or nil,
    }),
  },
    start,
    finish
end

local function diff_text(lines)
  return #lines > 0 and table.concat(lines, "\n") .. "\n" or ""
end

function M.patch(pair, source, references)
  if not pair then
    return nil
  end
  local diff = vim.diff(diff_text(pair.old.lines), diff_text(pair.new.lines), {
    result_type = "unified",
    algorithm = "histogram",
    ctxlen = 4,
  })
  local selected, include = {}, false
  for line in diff:gmatch("[^\n]+") do
    local old, old_count, new, new_count = line:match("^@@ %-(%d+),?(%d*) %+(%d+),?(%d*) @@")
    if old then
      local first, count = old, old_count
      if source.origin == "diffview:b" then
        first, count = new, new_count
      end
      first, count = tonumber(first), tonumber(count) or 1
      local last = first + math.max(0, count - 1)
      include = first <= source.last and last >= source.first
    end
    if include then
      selected[#selected + 1] = line
    end
  end
  if #selected == 0 then
    return nil
  end
  local old = pair.old.path and "a/" .. pair.old.path or "/dev/null"
  local new = pair.new.path and "b/" .. pair.new.path or "/dev/null"
  local patch = "--- " .. old .. "\n+++ " .. new .. "\n" .. table.concat(selected, "\n") .. "\n"
  if #patch > artifact_limit then
    return nil, "Diffview hunk exceeds 256 KiB. Saved the selected code without the patch."
  end
  references = references or {}
  return {
    name = "Captured Diffview hunk",
    media_type = patch_type,
    encoding = "text",
    data = patch,
    revision = references.new_commit or references.new_revision,
    base_revision = references.old_commit or references.old_revision,
    capture = { origin = "diffview:patch", git = next(references) and references or nil },
  }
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
    excerpt_first = (version.media_type == excerpt_type or first_line ~= 1) and first_line or nil,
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
    local version = anchor and anchor.version
    if
      version
      and version.media_type == patch_type
      and version.capture
      and version.capture.origin == "diffview:patch"
    then
      comparisons[#comparisons + 1] = { id = item.anchor_id, label = version.name, patch = version.data }
    else
      local snapshot = M.source(anchor)
      if snapshot then
        if not source then
          source = snapshot
        elseif snapshot.kind == "file" then
          attachments[#attachments + 1] = { id = item.anchor_id, label = anchor.version.name, source = snapshot }
        end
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
