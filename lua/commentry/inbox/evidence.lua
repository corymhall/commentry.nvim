local M = {}

local capture_limit = 256 * 1024
local excerpt_type = "text/plain; excerpt=1"
local patch_type = "text/x-diff"

local function newlines(text)
  local _, count = text:gsub("\n", "")
  return count
end

-- Byte limits apply to the blob payload; capture offsets count Unicode code points.
local function focus(lines, first, last)
  if not first or first < 1 or not last or last < first or last > #lines then
    return nil, "Invalid capture range"
  end
  local bytes = 0
  for i = first, last do
    bytes = bytes + #lines[i] + 1
    if bytes > capture_limit then
      return nil, "Selected code exceeds the 256 KiB capture limit. Select a smaller range."
    end
  end
  local from, through = first, last
  for _ = 1, 16 do
    if from > 1 and bytes + #lines[from - 1] + 1 <= capture_limit then
      from = from - 1
      bytes = bytes + #lines[from] + 1
    end
    if through < #lines and bytes + #lines[through + 1] + 1 <= capture_limit then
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
  local start_offset, end_offset, partial
  local from, through = 1, #source.lines
  if source.kind == "file" then
    local index, last = source.first - first_line + 1, source.last - first_line + 1
    from, through = focus(source.lines, index, last)
    if not from then
      return nil, through
    end
    partial = source.excerpt_first ~= nil or from > 1 or through < #source.lines
    start_offset, end_offset = 0, 0
    for i = from, last do
      local size = vim.fn.strchars(source.lines[i]) + 1
      if i < index then
        start_offset = start_offset + size
      end
      end_offset = end_offset + size
    end
  end
  local kind = source.kind == "file" and "file" or (origin and origin:match("^thread:") and "quote" or "text")
  local side = (origin == "diffview:a" or origin == "diffview:left") and "old"
    or (origin == "diffview:b" or origin == "diffview:right") and "new"
    or nil
  local revision = git.exact_commit or git.revision or (source.path and "working-tree" or nil)
  local provenance = {}
  provenance.origin = origin
  provenance.filetype = source.filetype ~= "" and source.filetype or nil
  provenance.modified = source.modified
  provenance.side = side
  provenance.revision = revision
  if next(git) then
    provenance.git = git
  end
  return {
    kind = kind,
    label = source.path or source.label or "Captured text",
    media_type = partial and excerpt_type or "text/plain",
    encoding = "text",
    data = table.concat(source.lines, "\n", from, through) .. "\n",
    path = source.path,
    first_line = source.path and (first_line + from - 1) or nil,
    start_offset = start_offset,
    end_offset = end_offset,
    provenance = next(provenance) and provenance or nil,
  }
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
  if #patch > capture_limit then
    return nil, "Diffview hunk exceeds 256 KiB. Saved the selected code without the patch."
  end
  references = references or {}
  return {
    kind = "diff",
    label = "Captured Diffview hunk",
    media_type = patch_type,
    encoding = "text",
    data = patch,
    provenance = {
      origin = "diffview:patch",
      revision = references.new_commit or references.new_revision,
      base_revision = references.old_commit or references.old_revision,
      git = next(references) and references or nil,
    },
  }
end

function M.excerpt(capture)
  if not capture or (capture.encoding and capture.encoding ~= "text") or type(capture.data) ~= "string" then
    return nil
  end
  local start_offset, end_offset = capture.start_offset, capture.end_offset
  if type(start_offset) == "number" and type(end_offset) == "number" then
    return vim.fn.strcharpart(capture.data, start_offset, end_offset - start_offset)
  end
  return capture.data
end

function M.source(capture)
  if not capture or (capture.encoding and capture.encoding ~= "text") or type(capture.data) ~= "string" then
    return nil
  end
  local text = capture.data
  local prov = type(capture.provenance) == "table" and capture.provenance or {}
  local lines = text == "" and {} or vim.split((text:gsub("\n$", "")), "\n", { plain = true })
  local origin = prov.origin
    or (prov.side == "old" and "diffview:left" or prov.side == "new" and "diffview:right" or nil)
  local path = type(capture.path) == "string" and capture.path or nil
  if not path or #lines == 0 then
    return { kind = "text", lines = lines, origin = origin }
  end
  local first_line = type(capture.first_line) == "number" and capture.first_line or 1
  local first, last = first_line, first_line + #lines - 1
  if type(capture.start_offset) == "number" and type(capture.end_offset) == "number" then
    first = first_line + newlines(vim.fn.strcharpart(text, 0, capture.start_offset))
    local selected = M.excerpt(capture)
    last = first + newlines((selected:gsub("\n$", "")))
  end
  local git = vim.deepcopy(type(prov.git) == "table" and prov.git or {})
  if not git.revision and type(prov.revision) == "string" then
    git.revision = prov.revision
  end
  return {
    kind = "file",
    path = path,
    lines = lines,
    first = first,
    last = last,
    excerpt_first = (capture.media_type == excerpt_type or first_line ~= 1) and first_line or nil,
    filetype = prov.filetype,
    modified = prov.modified,
    origin = origin,
    git = git,
  }
end

function M.detail(captures)
  local source, attachments, patches = nil, {}, {}
  for _, capture in ipairs(captures or {}) do
    if capture.kind == "diff" then
      patches[#patches + 1] = {
        id = capture.id,
        label = capture.label or "Saved diff",
        patch = capture.data,
        origin = type(capture.provenance) == "table" and capture.provenance.origin or nil,
      }
    else
      local snapshot = M.source(capture)
      if snapshot then
        if not source then
          source = snapshot
        elseif snapshot.kind == "file" then
          attachments[#attachments + 1] = { id = capture.id, label = capture.label or snapshot.path, source = snapshot }
        elseif #snapshot.lines > 0 then
          attachments[#attachments + 1] = {
            id = capture.id,
            kind = capture.kind,
            label = capture.label or (capture.kind == "quote" and "Quoted text" or "Captured text"),
            source = snapshot,
          }
        end
      end
    end
  end
  return {
    source = source or { kind = "text", lines = {}, origin = "general" },
    attachments = attachments,
    patches = patches,
  }
end

return M
