local Git = require("commentry.inbox.git_reference")
local M = {}

local function relative(root, path)
  root = vim.fs.normalize(root):gsub("/$", "")
  path = vim.fs.normalize(path)
  if path:sub(1, #root + 1) == root .. "/" then
    return path:sub(#root + 2)
  end
end

local git = Git.value

function M.project(directory)
  local path = vim.fs.normalize(vim.fn.fnamemodify(directory or vim.fn.getcwd(), ":p"))
  path = (vim.uv or vim.loop).fs_realpath(path) or path
  return git(path, { "rev-parse", "--show-toplevel" }) or (path == "/" and path or path:gsub("/$", ""))
end

function M.capture(bufnr, first, last)
  local diffview = require("commentry.diffview")
  if diffview.current_file_context(bufnr) then
    return diffview.capture(bufnr, first, last)
  end
  local path = vim.api.nvim_buf_get_name(bufnr)
  if path == "" or vim.bo[bufnr].buftype ~= "" then
    return nil, "Capture requires a normal named file buffer; use capture-text for copied text"
  end
  local contents = vim.api.nvim_buf_get_lines(bufnr, 0, -1, false)
  if first < 1 or last < first or last > #contents then
    return nil, "Invalid capture range"
  end
  local project = M.project(vim.fs.dirname(path))
  local relative_path = relative(project, path)
  if not relative_path then
    return nil, "File is outside the current project"
  end
  local head = git(project, { "rev-parse", "HEAD" })
  local source = {
    kind = "file",
    path = relative_path,
    first = first,
    last = last,
    lines = contents,
    filetype = vim.bo[bufnr].filetype,
    modified = vim.bo[bufnr].modified,
    git = {
      head = head,
      branch = git(project, { "branch", "--show-current" }),
      blob = head and git(project, { "rev-parse", head .. ":" .. relative_path }) or nil,
    },
  }
  return { project = project, source = source, references = Git.capture(project, source) }
end

local function slice(contents, first, last)
  local out = {}
  for i = math.max(1, first), math.min(#contents, last) do
    out[#out + 1] = contents[i]
  end
  return out
end

local function text(contents)
  return table.concat(contents, "\n") .. "\n"
end

local function is_foreign_worktree(thread)
  return thread.foreign_worktree == true or type(thread.project) ~= "string" or thread.project == ""
end

local function current_lines(thread)
  if is_foreign_worktree(thread) then
    return nil
  end
  local path = vim.fs.joinpath(thread.project, thread.source.path)
  local real = (vim.uv or vim.loop).fs_realpath(path)
  if real and not relative(thread.project, real) then
    return nil
  end
  for _, buf in ipairs(vim.api.nvim_list_bufs()) do
    if vim.api.nvim_buf_is_loaded(buf) and vim.api.nvim_buf_get_name(buf) == path then
      return vim.api.nvim_buf_get_lines(buf, 0, -1, false)
    end
  end
  local ok, contents = pcall(vim.fn.readfile, path)
  return ok and contents or nil
end

local function map_line(line, hunks, ending)
  local offset = 0
  for _, hunk in ipairs(hunks) do
    local old, count, new, size = unpack(hunk)
    if count == 0 then
      if old < line or (ending and old == line) then
        offset = offset + size
      end
    elseif line < old then
      break
    elseif line < old + count then
      return math.max(1, new + (ending and math.max(0, size - 1) or 0))
    else
      offset = offset + size - count
    end
  end
  return math.max(1, line + offset)
end

local function expand_excerpt(thread, source)
  if is_foreign_worktree(thread) then
    return source
  end
  local original = Git.lines(thread.project, source.git and source.git.exact_blob)
  if not original then
    return source
  end
  for index, line in ipairs(source.lines) do
    if original[source.excerpt_first + index - 1] ~= line then
      return source
    end
  end
  local full = vim.tbl_extend("force", source, { lines = original })
  full.excerpt_first = nil
  return full
end

local function compare_excerpt(thread, source, mode, context)
  local origin = source.excerpt_first
  local first = math.max(origin, source.first - context)
  local last = math.min(origin + #source.lines - 1, source.last + context)
  local before = slice(source.lines, first - origin + 1, last - origin + 1)
  if is_foreign_worktree(thread) then
    return {
      lines = before,
      first = first,
      filetype = source.filetype or "text",
      label = "Saved excerpt / " .. source.path .. ":" .. first .. "-" .. last,
      outdated = false,
      unavailable = false,
      foreign = true,
    }
  end
  local current = current_lines(thread)
  local target = current and M.locate(thread)
  if mode == "original" or not target then
    return {
      lines = before,
      first = first,
      filetype = source.filetype or "text",
      label = "Saved excerpt / " .. source.path .. ":" .. first .. "-" .. last,
      outdated = current == nil or (mode ~= "original" and target == nil),
      unavailable = current == nil,
      unlocated = current ~= nil and mode ~= "original" and target == nil,
    }
  end
  local current_first = math.max(1, target.first - (source.first - first))
  local after = slice(current, current_first, target.last + last - source.last)
  local diff = vim.diff(text(before), text(after), { result_type = "unified", ctxlen = context })
  local live = vim.deepcopy(source)
  live.lines, live.first, live.last, live.excerpt_first = current, target.first, target.last, nil
  return {
    lines = diff == "" and before or vim.split(diff, "\n", { plain = true }),
    first = first,
    current_first = current_first,
    current_source = live,
    label = "Saved excerpt -> current code",
    filetype = diff == "" and (source.filetype or "text") or "diff",
    changed = diff ~= "",
    outdated = false,
  }
end

function M.compare(thread, mode, context)
  context = context or 4
  local source = thread.source
  if source.excerpt_first and context > 4 then
    source = expand_excerpt(thread, source)
  end
  if source.kind ~= "file" then
    return { lines = source.lines, label = "Original capture / no file anchor", filetype = "text", outdated = false }
  end
  if source.excerpt_first then
    return compare_excerpt(thread, source, mode, context)
  end
  local first, last = math.max(1, source.first - context), math.min(#source.lines, source.last + context)
  local before = slice(source.lines, first, last)
  if is_foreign_worktree(thread) then
    return {
      lines = before,
      label = "Original capture / " .. source.path .. ":" .. first .. "-" .. last,
      filetype = source.filetype or "text",
      outdated = false,
      unavailable = false,
      foreign = true,
      first = first,
    }
  end
  local current = current_lines(thread)
  if mode == "original" or not current then
    return {
      lines = before,
      label = "Original capture / " .. source.path .. ":" .. first .. "-" .. last,
      filetype = source.filetype or "text",
      outdated = current == nil,
      unavailable = current == nil,
      first = first,
    }
  end
  local hunks = vim.diff(text(source.lines), text(current), { result_type = "indices", algorithm = "histogram" })
  local outdated = false
  for _, hunk in ipairs(hunks) do
    if
      (hunk[2] > 0 and hunk[1] <= source.last and hunk[1] + hunk[2] > source.first)
      or (hunk[2] == 0 and hunk[1] >= source.first and hunk[1] < source.last)
    then
      outdated = true
    end
  end
  local after = slice(current, map_line(first, hunks), map_line(last, hunks, true))
  local diff = vim.diff(text(before), text(after), { result_type = "unified", ctxlen = context })
  return {
    lines = diff == "" and before or vim.split(diff, "\n", { plain = true }),
    label = (outdated and "Outdated / approximate diff / " or "Since comment / ")
      .. ("%s:%d-%d"):format(source.path, source.first, source.last),
    filetype = diff == "" and (source.filetype or "text") or "diff",
    changed = diff ~= "",
    outdated = outdated,
    first = first,
    current_first = map_line(first, hunks),
    current_source = #current > 0 and vim.tbl_extend("force", source, {
      lines = current,
      first = math.min(#current, map_line(source.first, hunks)),
      last = math.min(#current, map_line(source.last, hunks, true)),
    }) or nil,
  }
end

function M.sections(thread, context)
  local sections, outdated = {}, false
  local function add(id, title, detail, comparison, source, collapsed)
    sections[#sections + 1] = {
      id = id,
      title = title,
      detail = detail,
      comparison = comparison,
      source = source,
      collapsed = collapsed or false,
    }
  end
  local locations, excerpts = {}, {}
  if thread.source and thread.source.kind == "file" then
    locations[1] = { id = "original", label = "Original capture", source = thread.source }
  end
  for _, attachment in ipairs(thread.attachments or {}) do
    if attachment.source and attachment.source.kind == "file" then
      locations[#locations + 1] = attachment
    elseif attachment.source and #(attachment.source.lines or {}) > 0 then
      excerpts[#excerpts + 1] = attachment
    end
  end
  local original_shown = false
  for _, location in ipairs(locations) do
    local comparison = M.compare(vim.tbl_extend("force", thread, { source = location.source }), "since", context)
    local source, target = location.source, comparison.current_source
    local title = comparison.foreign and "Saved snapshot / "
      or comparison.unlocated and "Saved excerpt / "
      or comparison.unavailable and "Saved snapshot / "
      or comparison.changed and "Changed locally since attached / "
      or "Current code / "
    local detail = comparison.foreign and "Captured in another worktree / "
      or comparison.unlocated and "Location changed or ambiguous / "
      or comparison.unavailable and "File unavailable / "
      or comparison.changed and "Saved snapshot -> working tree / "
      or "Matches saved snapshot / "
    local coords = ("%s:%d-%d"):format(source.path, (target or source).first, (target or source).last)
    if comparison.current_first and not comparison.changed and not comparison.unavailable then
      comparison.first = comparison.current_first
    end
    add("location:" .. location.id, title .. coords, detail .. location.label, comparison, target or source, false)
    outdated = outdated or comparison.outdated
    original_shown = original_shown or (location.id == "original" and not comparison.changed)
  end
  if not original_shown and thread.source and (thread.source.kind == "file" or #thread.source.lines > 0) then
    local src = thread.source
    add(
      "original",
      "Original context" .. (src.path and " / " .. src.path or ""),
      "Captured when this conversation started",
      M.compare(thread, "original", context),
      src,
      src.kind == "file" or #src.lines > 6
    )
  end
  for index, attachment in ipairs(excerpts) do
    local src = attachment.source
    local detail = attachment.kind == "quote" and "Quoted excerpt" or "Captured text"
    add(
      "attachment:" .. (attachment.id or index),
      attachment.label or detail,
      detail,
      { lines = src.lines, label = attachment.label or detail, filetype = "text", outdated = false },
      src,
      #sections > 0 and #src.lines > 6
    )
  end
  local had_sections = #sections > 0
  for index, event in ipairs(thread.patches or {}) do
    add(
      "patch:" .. (event.id or index),
      event.label or "Saved diff",
      event.origin == "diffview:patch" and "Saved with the original selection" or "Saved diff capture",
      { lines = vim.split((event.patch:gsub("\n$", "")), "\n", { plain = true }), filetype = "diff" },
      nil,
      had_sections or index > 1
    )
  end
  if #sections == 0 then
    add("empty", "Project conversation", "No code or excerpt attached", { lines = {}, filetype = "text" })
  end
  return sections, outdated
end

function M.locations(thread)
  local locations = {}
  for _, attachment in ipairs(thread.attachments or {}) do
    if attachment.source and attachment.source.kind == "file" then
      locations[#locations + 1] = attachment
    end
  end
  if thread.source and (thread.source.kind == "file" or #thread.source.lines > 0 or #locations == 0) then
    locations[#locations + 1] = { id = "original", label = "Original capture", source = thread.source }
  end
  return locations
end

local function unique_block(current, block)
  local found
  if #block == 0 then
    return nil
  end
  for start = 1, #current - #block + 1 do
    local matches = true
    for index, line in ipairs(block) do
      if current[start + index - 1] ~= line then
        matches = false
        break
      end
    end
    if matches then
      if found then
        return nil
      end
      found = start
    end
  end
  return found
end

function M.locate(thread, contents)
  if thread.source.kind ~= "file" then
    return nil, "This item has no code location"
  end
  if not contents and is_foreign_worktree(thread) then
    return nil, "Open the thread's worktree to jump to its code"
  end
  local current = contents or current_lines(thread)
  if not current then
    return nil, "Outdated location: file unavailable"
  end
  local source = thread.source
  if source.excerpt_first then
    local start = unique_block(current, source.lines)
    local first = start and (start + source.first - source.excerpt_first)
      or unique_block(
        current,
        slice(source.lines, source.first - source.excerpt_first + 1, source.last - source.excerpt_first + 1)
      )
    if first then
      return {
        path = vim.fs.joinpath(thread.project, source.path),
        first = first,
        last = first + source.last - source.first,
      }
    end
    return nil, "Outdated location: selected excerpt changed or is ambiguous"
  end
  local hunks = vim.diff(text(source.lines), text(current), { result_type = "indices", algorithm = "histogram" })
  local first, last = map_line(source.first, hunks), map_line(source.last, hunks, true)
  local selected = slice(source.lines, source.first, source.last)
  if last - first == source.last - source.first and vim.deep_equal(slice(current, first, last), selected) then
    return { path = vim.fs.joinpath(thread.project, source.path), first = first, last = last }
  end
  local moved = unique_block(current, selected)
  if moved then
    return {
      path = vim.fs.joinpath(thread.project, source.path),
      first = moved,
      last = moved + source.last - source.first,
    }
  end
  return nil, "Outdated location: selected code changed or is ambiguous"
end

return M
