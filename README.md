# commentry.nvim

Neovim plugin for a project-scoped conversation inbox, local diff reviews,
persisted comments, and optional agent handoff.

## Universal inbox

The inbox works independently of Diffview:

- `:Commentry comment` captures the current file line and opens a multiline
  comment editor. `:'<,'>Commentry comment` captures a visual line range.
- `:Commentry capture-text` comments on text from the unnamed register.
  `:Commentry capture-text +` uses the system clipboard when a clipboard
  provider is available.
- `:Commentry inbox` opens the current project's unresolved threads. The list
  is on the left, the conversation in the middle, and any source or diff on the
  right. Without source content, only the list and conversation are shown.
  `:Commentry inbox all` shows unresolved threads across all projects and named inboxes.
- `:Commentry inbox named agent-friction` opens a named cross-project inbox.
  Items show their originating project in the list and its full path in the
  conversation. Use `f` to filter this inbox. Project inboxes exclude these items.
  Names use up to 64 lowercase letters, digits, underscores or hyphens and start
  with a letter or digit. Inboxes exist when their first thread is created.
- `:Commentry new-thread` starts a project conversation with no selection,
  clipboard contents, or file anchor. Press `n` inside the inbox for the same action.

Inside a named inbox, `n` saves a conversation directly to that inbox, recording
Neovim's current project as its origin. Named inboxes support replies, read state
and resolution, but no agent queue or delivery. They share the configured backend;
this does not introduce cross-account sharing or new permissions.

Submit and list items through Executor, without a harness hook:

```sh
printf '%s\n' '{"inbox":"agent-friction","project":"/path/to/project",' \
  '"author":"agent","body":"Discovery required five calls."}' |
  executor call tools.commentry.create --input-file -
printf '%s\n' '{"inbox":"agent-friction"}' |
  executor call tools.commentry.list --input-file -
```

JSON requests and publication manifests accept the same optional `inbox` field.
Use `publish` with a durable `request_id` for retry-safe submissions. Receipt
lookups must include the same inbox, originating project and request ID. Omitting
`inbox` preserves existing project behavior. Omitting both project and inbox from
listing or change queries includes all destinations. With both, project filters
the named inbox by origin. Deploy the updated Executor app and its migrations
before using named inboxes with a configured backend.

New Neovim comments and project threads save as pending reviews. In the inbox,
`ge` edits a pending comment and `gd` discards it after confirmation. `r` also
opens the editor for pending comments. Saving does not queue delivery. `s` sends
one thread and `gs` sends new project comments. Queuing freezes the comment,
even if delivery fails or is cancelled. After sending, `r` adds a reply instead.
The captured source stays unchanged when editing. Existing conversations are
not converted to pending reviews.

The editor uses `Ctrl-s` or normal-mode `Enter` to save. Normal-mode `Esc`,
`q`, or `Ctrl-c` cancels. Insert-mode `Esc` returns to normal mode. The inbox uses
`j`/`k` in its list to select a thread, `r` to reply, `x` to resolve or reopen,
`gs` to send all new project comments to the agent queue,
`za` to fold source sections, `e` to expand or collapse surrounding code,
`i` to inspect capture and Git details, `?` for help, `R` to refresh,
and `q` to close. `Ctrl-h/j/k/l` moves between panels. Plain `h/j/k/l` retains
normal text navigation. Resolving also marks the item read. Reopening preserves
read state, and later incoming activity can make a resolved item unread again.
Closing an inbox panel with a native window command
closes the inbox view; `:Commentry inbox` opens it again.
Message headers use full-width highlighted bands with bold uppercase author
labels and non-italic timestamps. Taller windows add a row of header padding;
short windows keep compact single-row bands. Colors follow the active theme.
The `CommentryInboxMessageHeader`, `CommentryInboxMessageHuman`,
`CommentryInboxMessageAgent`, `CommentryInboxMessageTime` and
`CommentryInboxMessageFoldText` highlight groups can be customized.
The latest message from `You` and the latest agent message stay expanded by
default; older messages collapse into one-line author, time and text summaries.
Consecutive folds stay compact, with one blank row before the next expanded
message. `za` toggles a message and `zR`
expands all messages. Manual fold choices survive refreshes and thread switches.
Messages remain in chronological order, and the reply area is never folded.
Replies live beneath the conversation in the thread buffer. Press `r` to start
editing, `:write` to save the reply, then `s` to send it. In the source pane,
select text visually and press `r` to quote it into the reply with `>` prefixes.
Diff markers are preserved and display-only line numbers are omitted.
In the conversation pane, visual `mc` quotes selected text into the reply.
Visual `mn` opens a new thread composer with the selection quoted and retains
it as a text capture linked to the original thread. Save or send explicitly.
With Snacks animations enabled, jumping to code briefly highlights the target
range and newly arriving agent messages fade into the conversation. Disable
these effects with `vim.g.snacks_animate = false` or its buffer-local equivalent.
Unsaved replies survive thread switches and closing/reopening the inbox during
the current Neovim session. While a reply is modified its displayed history stays
fixed; saving reloads the latest conversation. Changes to existing history are
rejected on save. Undo those changes and write only beneath the reply heading.
The thread buffer keeps normal editing keys such as `i`, `a`, `u`, `d`, and `x`.
Use the list or source pane for filtering, resolution, and other inbox actions.
Below 140 editor columns, source content stacks beneath the conversation.
At larger widths, the conversation is in the middle and source is on the right.
The source pane appears only when there is captured text, code or a comparison
to display. Standalone conversations use the full space beside the list. The
layout adapts when resized without overriding manually resized panes on thread
selection or refresh. No colorscheme overrides are added. Open Commentry in
your normal Neovim configuration to use your theme and configured integrations.

Press `gy` in any inbox panel to copy a reference to the selected thread to
the system clipboard. Paste it into another agent session to ask it to read
the thread. A bound inbox copies the workspace, project and thread IDs.
The original inbox copies the project path and thread ID. Neither includes
conversation contents, sends work, or marks the thread read.

Press `/` in the list or `g/` in any inbox panel to find a conversation by
search. Search previews never mark threads read. `Tab` and `Shift-Tab` cycle
panels. `gz` maximizes the focused panel and restores its layout on a second
press. These navigation keys work in normal mode, leaving insert-mode editing
unchanged. Panel proportions adapt on every resize, not only at the breakpoint.
Compact status labels distinguish drafts, saved unsent replies, queued work,
requests not yet fetched, and requests awaiting answers. Inbox counters show visible threads and unread
activity. Key hints live in panel statuslines and `?` rather than crowded titles.
Popups use NUI for consistent borders, padding and resize handling.

### From copied text to code

For bound projects, use the workspace (v2) tools: publish with
`v2.threads.publish`, attach saved anchors with `v2.threads.attach`, and
record comparisons with `v2.comparisons.create`. Use a durable `key` for
workspace writes. The examples below apply to the original inbox (v1).

Capture questions, answers or notes from your agent conversation as inbox
items. Agents can answer the same thread and use Executor's `attach` tool to
add named code locations with saved file snapshots and Git information.
The copied text remains the original capture. Supplying `attachment_id`
replaces that location while preserving its ID. Agent attachment updates become
unread, and do not resolve the conversation.

Agents publish new review topics with Executor's `publish` tool. One call saves
1 to 25 separate items with summaries, code locations and comparisons. Each
submission has a durable `request_id` and each topic has a unique `key`.
`publications.read` recovers the compact receipts after a lost response.
Retrying the exact same ID and payload returns the original thread IDs;
different content at that ID is rejected. A submission commits completely or
rolls back completely.

File sources may contain a focused excerpt. `first` and `last` remain absolute
selection lines; `excerpt_first` is the absolute file line of `lines[0]`.
For example, a selection at line 401 can use `first=401`, `last=401`,
`excerpt_first=400` and three lines of text. Omitting `excerpt_first` retains
the complete-file format. Excerpts follow uniquely matching code. Changed or
ambiguous locations remain saved excerpts instead of guessing a destination.
Neovim's original (unbound) inbox continues to save complete file snapshots.

The source pane shows saved agent comparisons, every attached code location,
and the original context together. A review's chosen primary comparison appears
first, with supporting evidence folded. Without an explicit choice, the first
saved comparison stays first as more evidence arrives. Comparisons are labeled
as saved before/after text, which may describe a proposal. Code sections
show current local excerpts, or a focused diff labeled **Changed locally since
attached** when they differ from the saved snapshot. Missing files show a
**Saved snapshot** instead. Original code context and long copied excerpts start
collapsed; `za` folds or unfolds any section. Fold choices survive refreshes.

Agents use `revise` to maintain a short current review title and summary above
the discussion, and choose `primary_comparison` by its saved ID. Updating a
summary requires `expected_review` with its current review ID. The original
capture and messages remain intact. Original findings follow the same
message-folding policy. An original finding stays expanded if it is still the
latest agent message; otherwise it starts folded.
`comparison_id` replaces an agent's own comparison while retaining its ID and
prior content in history. These updates become unread without resolving the
conversation or changing previously submitted requests.
`archiveComparison` withdraws an agent's own misleading comparison from the
active view while preserving its history.

Press `gl` to jump to a section. `gf` opens the file for the code section under
the source cursor in your original editing window. Saved comparisons without a
code location never guess a file. In other panels, `gf` uses the source section
or defaults to the first code location. Changed or ambiguous destinations stay
visible in the inbox. Visual `r` quotes include the section's location or label.

Code buffers show gutter markers for open threads loaded from the inbox, with a
range highlight and short reply preview for the active thread. Markers update
from cached snapshots as you edit, without backend calls on keystrokes. `gC`
returns from a visited code buffer to the thread under the cursor, offering a
picker for overlapping threads. It is installed only if that key is free.
`<Plug>(CommentryThread)` is also available for your own mapping.
Inbox refresh loads new attachments and replies.

### Executor backend

The Commentry Executor app owns inbox conversations, evidence, read state,
request claims and agent selections in its SQLite database. Neovim, Pi and
the local runtime adapter invoke the same MCP tools through the official
Executor CLI. The [architecture invariants](docs/backend-architecture.md)
define the boundary for these and future clients.

Deploy the app in `integrations/executor` with the slug `commentry`.
Bound Pi and Neovim inboxes require the current v2 deployment and the
current local `commentry` CLI (`mise run install-commentry`). Both
use the same local helper to keep an Executor connection warm.
[Install the official Executor CLI](https://executor.sh/docs/run/cli/from-a-shell),
add it to PATH and sign in to the app's host:

```sh
executor login --host https://YOUR_EXECUTOR
executor search --namespace commentry
```

Approve the browser link and code printed by login. Executor manages the
credentials and uses the most recently signed-in host by default. Set
`EXECUTOR_HOST` in the client environment to select a specific host when you
use more than one. Neovim, Pi and subprocesses inherit that selection.

#### Bind a checkout to a workspace project

To use the [workspace conversation API](integrations/executor/README.md#conversation-api-v2),
link your existing Executor account to a Commentry workspace. From the checkout:

```vim
:Commentry inbox bind
:Commentry inbox
```

If there is a choice, select the workspace and project by name. The binding
is stored for this Git worktree or directory in Neovim's state directory.
For automation, use `:Commentry inbox bind WORKSPACE_ID PROJECT_ID [IDENTITY]`.

A bound project uses the same capture, pending comment, reply, and agent
controls in `:Commentry inbox`. `:write` saves a reply and `s` sends it.
Opening the inbox restores the previous selection without marking it read.
`:Commentry inbox THREAD_ID` opens a specific workspace conversation. The
inbox checks for updates while active. Read positions and explicit unread
flags follow the Executor membership across clients.

An expired delivery shows **Needs attention** at the next inbox refresh, even
if the conversation did not change. After checking for partial work, press
`t` to send the same saved request to the attached agent with a fresh claim.
Expiry never resends work automatically.

New file comments save the exact selected text and up to 16 nearby lines on
both sides, rather than uploading the entire file. A matching local Git blob
is recorded as a pointer to the full version. Press `e` in the inbox to use
it as the baseline when available; this does not fetch from a remote. Unsaved
changes still use the captured text. For two-sided Diffview captures, the
intersecting hunks are saved as folded evidence in the source pane. Oversized
hunks can be omitted without losing the selection. The selection itself must
fit within one 256 KiB artifact. Existing captures are unchanged.

Binding does not move existing inbox history. Unbound checkouts, `inbox all`,
and named inboxes still use the original operations. `:Commentry inbox unbind`
removes only the local binding; reopen the inbox to return to the original
project view. Agents receiving workspace requests fetch the saved assignment
and finish it through Executor's v2 tools. Pi's other native inbox operations
still address the original backend.

To import an existing legacy JSON export, call
`executor call tools.commentry.migration.import --input-file inbox-backup.json`.
The import preserves IDs, history and captures and aborts on conflicts.
Running clients report errors when Executor is unavailable.

In codemode, discover tools in the installed app namespace, normally
`commentry`. The following recipes are for the original inbox (v1). For
`COMMENTRY_BATCH_V2` and workspace references, load the Commentry skill
and see the [workspace API](integrations/executor/README.md#conversation-api-v2).

Use `publish`, `publications.read`, `list`, `read`, `create`, `reply`, `finish`, `attach`, `comparison`,
`revise`, `archiveComparison`, `readState`, `resolve`, `changes`, and `revision`.
A delivered request supplies
its thread and claim IDs. `finish` saves the answer and completes those claims
atomically without resolving the conversation. `reply` adds a comment without
completing a delivery claim. The packaged `commentry` skill explains this flow.
Delivered comments use `requests.read` with the notification's project and items.
It returns at most five claims per page and 2000 Unicode characters of context
per claim. Continue with `next_cursor`; use `requests.context` and
`context.next_offset` for more text. Earlier answered discussion is available
through its history section. The saved submission excludes later replies.
Inactive claims return status only. The read mutation acknowledges fetched claims
and includes bounded recent history and section metadata. Full `read` remains the editor's complete
thread protocol. Print Executor's checked execution value rather than both MCP
response representations.

Project identities are canonical checkout paths supplied by the local client;
matching other machines' checkout paths is not automatic.

### Delivery receipts and recovery

In a bound inbox, an agent fetches and acknowledges the active attempt before
acting, and uses `v2.requests.finish` with that attempt and a durable `key`.
The receipts and CLI examples below describe v1.

Submission to the harness is not proof the agent read a request. Claimed work
shows **Submitted / Not acknowledged** until the agent calls Executor's
`requests.read`. That mutation records `acknowledged_at` only for the returned
page. It does not mark human activity read, complete work, or resolve threads.
Fetched work shows **Fetched / Awaiting answer**.

Press `gn` in the inbox to notify again about an outstanding request, retaining
its snapshot and claim. Repeated notifications are reminders, not new work.
To use a different selected agent, explicitly choose handoff. Handoff invalidates
the old claim before redispatching the same request. A late old answer is rejected.
The CLI equivalent is `commentry agent --project . notify t-THREAD --queue-id
e-REQUEST`, adding `--handoff` only for an intentional change of agent.
A reminder is not a guarantee against an agent independently repeating effects.

Context reads include bounded recent history, available sections, and the
current and submitted last message IDs, separate from the frozen submission.
Use `requests.context` to continue through larger sections.

Use a durable `request_id` on `reply` and `finish`.
Exact retries return the original receipt without another message; changed
content at the same ID is rejected. Finish saves the answer and completes the
specified claims atomically, without resolving the thread. Answer in the original
inbox thread rather than only terminal chat.

### Read state and filters

`*` marks unread activity. Messages, code attachments and comparisons authored by anyone other
than the local `You` label are incoming activity. Own replies do not clear unread
messages. List previews leave unread state intact. `Enter`, or moving into the
conversation panel, marks the displayed activity read. Agent comparisons appear
automatically as labeled sections in the source pane.
A newer concurrent reply
stays unread. `u` explicitly toggles read/unread. Executor reads never consume
the human reader's unread state.

The default filter is **open**, excluding resolved threads in both project and
all-project views. Press `f` for all, unread, read, open, resolved, or queued
filters. Choose **all** or **resolved** to revisit resolved conversations. An
explicitly requested resolved thread remains visible until `R` or a filter
change. Commands such as `:Commentry inbox unread` open a project filter directly. `:Commentry inbox
all` still selects all projects; use `f` to filter that scope. A thread opened
from the unread filter remains visible while you read it. `R` or changing filters
reapplies the filter. External writes refresh approximately every 1.5 seconds
while the inbox is active in normal mode, retaining the selected thread and
scroll position. `R` also refreshes comparisons after source edits.

### Pi session provenance

Threads retain optional `session_activity` entries identifying the Pi session
that performed each recorded mutation or fetched an active request. Entries
include the action, timestamp, event or message ID, and applicable claim IDs.
This is separate from the delivery target. A replacement session can fetch or
answer a request without rewriting the original session attribution.

The native Pi tool supplies the current session ID automatically. Direct
Executor mutations and `requests.read` accept optional
`session: { harness: "pi", id: "<actual Pi session ID>" }`. Omitted identity
remains unknown, including historical actions. These are caller provenance,
not authenticated session ownership or evidence that an agent is working.
Read-only inspection is not logged.

Full thread reads expose the activity log. For delivered requests, fetch
`requests.context` with `section: "sessions"` and follow `next_offset` to
inspect it without loading full captures. Use a recorded session ID with
`evaler session show SESSION_ID` or `evaler session search SESSION_ID --query "phrase"`
when Evaler has access to that session. Transcripts are not uploaded to Commentry.
Retries keep original attribution and do not add duplicate replies or fetches
from the same session for the same claim.

### Native Pi integration

Requires Pi 1.5+ on macOS or Linux. Install the CLI and load the local Pi package:

```sh
mise run install-commentry
pi install /absolute/path/to/commentry.nvim/integrations/pi
```

Install the shared `skills/commentry` skill in your agent's skill directory if
it is not already discoverable. Restart Pi or use `/reload`. The extension
activates its `commentry` tool in interactive or RPC sessions when the official
Executor CLI can reach the app.

In Rex, the extension owns a private Unix socket for its foreground process.
The CLI verifies the target, Pi session, project and inbox directory before
submitting through Pi's native follow-up or steering API. It never pastes into
the composer or presses terminal keys. Socket acceptance is separate from
agent fetch acknowledgement and answer completion. Lifecycle shutdown closes
the receiver; a stale or unavailable receiver fails visibly.

Select the running Pi through the existing inbox agent picker. Threads remain
session-independent. Queue and steer controls are unchanged. `/commentry`
opens the project's Neovim inbox through the existing Rex opener. Outside Rex,
the extension does not expose a receiver for external agent selection.

#### Reviewing threads inside Pi

With Pi 1.7+ and a checkout bound by `:Commentry inbox bind`, use
`/threads inbox` for a full-terminal review or `/threads cards` for floating
cards on the right. `/threads` reuses your last layout in that Pi process.
The view starts the local `commentry` helper on first use and reuses its
Executor connection across layout changes and reopening the view in that
session. It uses your existing Executor sign-in and closes on session switch,
reload, or exit. Recent
conversations are cached for that bound project in memory. Switching threads
uses the cache or fetches just the conversation. The view checks for updates
when Pi finishes a turn with work outstanding and polls for changes from other
clients.

The parked cards leave the Main editor active. In fullscreen mode, click a
card or its conversation to focus it. Click the Main composer to type there
with the docked conversation still open. If the conversation covers the
composer, click the Cards header to park it. `F8` also switches focus and
parks the conversation when returning to Main. Both drafts are kept.
The arrows switch threads, `z` changes the conversation size, and `Esc`
steps back to the parked cards. A narrow terminal opens the larger view
directly. Use `/threads close` in Main to hide the card stack.

- `n` starts a thread (title on the first line, comment below); `r` replies.
  `Shift+Enter` adds a line, `Enter` saves to Executor, and `Esc` keeps a
  private draft for this workspace binding in this Pi session. Draft text is not submitted or sent by
  **Send All Ready**. Edit a draft saved from Neovim in Neovim before
  replying to it in Pi.
- `s` sends the current ready thread, `S` sends all ready threads in the
  current view, and `t` explicitly steers with the selected thread. Normal
  sends queue as native Pi follow-ups. Work is saved and claimed in Executor
  first, then goes directly to the current Pi session, including outside Rex.
  `d` delivers saved, unclaimed work already routed to this session.
- `p` switches between the whole v2 project and threads opened for work from
  this Pi session (saved or submitted here). A session with no tracked threads
  starts in the project view. `m` explicitly marks the whole thread read,
  including saved evidence at the shown thread version. `x` resolves or reopens
  a thread independently of delivery. Pi shows the 25 most recent messages;
  use Neovim for older history and saved evidence.

Pi delivery now requires the native extension by default. For an intentional
terminal-only fallback, set `COMMENTRY_PI_TRANSPORT=rex` in the environment of
the CLI or Neovim. Native errors never trigger fallback. Codex continues through
Rex. A custom `COMMENTRY_INBOX_DIR` must agree between Pi and Neovim.
`COMMENTRY_EXECUTABLE` selects the CLI for the extension; otherwise it prefers
`~/.local/bin/commentry`, then PATH. `COMMENTRY_PI_RUNTIME_DIR` can override the
private socket directory, normally `/tmp/commentry-pi-UID`.

The extension briefs new sessions to use Commentry for decisions and substantial
handoffs. Detailed operation and recovery guidance stays in the skill.
Plannotator is optional. To enable it for one session without globally
installing its extension:

```sh
pi -e npm:@plannotator/pi-extension
```

That opt-in session can receive Plannotator's own tools and guidance. Do not
publish the same question or report into both inboxes by default. No web UI,
cross-machine project identity, or general-purpose background bridge is added.

Run `mise run test_pi` for isolated socket tests. With Pi installed and
`mise run setup_executor` done, `mise run smoke_pi` exercises native delivery,
session replacement, and Cards focus in stock Pi without model calls or user
inbox data.

### Existing agents through Rex

The inbox sends requests to Pi or Codex already running in Rex. Press `S` to
select an agent in the current worktree. If none is found, the picker shows
agents in other worktrees of the same repository. Separate clones are excluded.
Rex supplies discovery, process identity,
status and terminal delivery for Codex or explicit Pi fallback. Pi normally uses
the native extension. The harness manages its own native queue.
Agent discovery and delivery use the existing Rex session.

Load the reusable actions in Rex `init.lua` and run `rex config reload`:

```lua
dofile("/path/to/commentry.nvim/integrations/rex/agents.lua").setup()
```

The actions work independently of Commentry:

```bash
rex do agent_list
rex do agent_list project=/absolute/project/path
rex do agent_get target='TARGET_ID_FROM_LIST'
rex do agent_queue target='TARGET_ID_FROM_LIST' text='Review this change'
rex do agent_steer target='TARGET_ID_FROM_LIST' text='Also check cancellation'
rex do agent_read target='TARGET_ID_FROM_LIST'
rex do agent_focus target='TARGET_ID_FROM_LIST'
```

Targets from `agent_list` identify the Rex session, pane and foreground process.
A restarted or replaced agent requires selecting its new target. `agent_list`
filters directories by the supplied absolute path and its descendants.
Commentry additionally resolves Git roots when selecting project agents.
`agent_get` reports the current status. `agent_read` returns terminal text,
not a structured conversation transcript. OpenCode is not implemented.

Press `gs` in the inbox to send all open threads with new comments from you,
including threads hidden by the current filter. It always uses the native agent
queue as one compact notification. The agent fetches each thread and its
submitted snapshot through Executor, then replies to each thread separately.
Notifications include up to 1200 Unicode characters of the newest submitted
human message per request, with an explicit truncation flag. Captures and full
history stay behind the context tools. In the all-projects view it uses the selected thread's project.
Resolved threads, agent-only notes and already delivered comments are skipped.
Existing pending requests are delivered without adding copies. With no agent
attached, requests are saved for delivery. Attaching an agent batches pending
queue requests into one notification, with separate claims for each thread.
Pending steer requests remain separate and preserve their delivery order. The
result reports sent, saved and skipped counts, or threads needing attention. Failed requests still require
explicit retry after inspection.

The new-thread composer uses `Ctrl-s` to save and `Ctrl-d` to save and send.
Inline replies use `:write` to save, followed by `s` to send. Press `m` to
choose queue or steer, then `s` to send the selected thread. Both modes submit
immediately, including while the agent is working. Pi normally uses its native
extension APIs. For terminal delivery, the adapter keys are:

| Harness | Queue | Steer |
| --- | --- | --- |
| Codex | Tab | Enter |
| Pi | Alt-Enter | Enter |

Queue uses the harness's native follow-up behavior. Steer uses its direct
submission behavior. When idle, the harness can begin processing immediately.
There is no Commentry worker waiting for idle and no new agent session.
Terminal delivery uses bracketed paste and the submission key in one write.
That fallback uses the existing composer, which should be clear of unfinished
drafts. Native Pi delivery does not touch the composer.
Blocked, unknown and error states require attention before delivery. Status
reports must identify the foreground process. Approvals stay in the agent UI.

For customized harness keybindings, pass adapters to `setup` instead of using
its defaults. Values are terminal byte sequences:

```lua
dofile("/path/to/agents.lua").setup({
  adapters = {
    codex = { queue = "\t", steer = "\r" },
    pi = { queue = "\27[13;3u", steer = "\r" },
  },
})
```

Commentry retains immutable request snapshots, thread IDs and claim IDs for
reply attribution. Delivered requests contain the IDs for Executor's
`requests.read` and `finish` tools. Finishing saves the answer and completes
the specific claim atomically. Pending means saved in Executor and waiting for delivery. Sent means submitted to the harness.
Terminal writes and status changes do not automatically complete a request.
Completion does not resolve a conversation. Agents can attach focused comparisons
while preserving the original capture.

Sending an unchanged active request shows "Nothing new to send. There are no
new messages."
With no selected agent, requests remain queued in the inbox. Selecting an agent or
using `a` to deliver pending requests sends them to its native queue. Press `a`
for status, focus, selection and detach. Detaching leaves delivered work intact.
A failed or partial write is never replayed automatically. Inspect the agent
before retrying with `t`. Sending the same failed snapshot keeps its failure
visible. A late agent answer can still finish its original claim until that
request is explicitly retried. Cancelling an inbox claim does not remove work already
submitted to the harness's native queue.

For the original v1 inbox, use:

```bash
commentry agent --project . list
commentry agent --project . attach 'TARGET_ID_FROM_LIST'
commentry agent --project . status
commentry agent --project . dispatch
commentry agent --project . dispatch --thread t-THREAD --queue-id e-REQUEST
commentry agent --project . steer t-THREAD
```

The targeted `dispatch --thread ... --queue-id ...` form submits a saved v1
request through the project's selected local agent. For a bound v2 project,
use `attach --select-only` to select without dispatching v1 work, and use
`commentry agent --project . inbox-v2 --workspace WORKSPACE --project-id PROJECT
--action dispatch` to deliver saved v2 work. Include `--identity` if the
binding selects one.

Agent payloads retain original selection coordinates. `excerpt_first` identifies
the original file line represented by `lines[0]` in a focused excerpt.

### Clipboard capture through Rex

Install the binary with `mise run install-commentry`, then load
`integrations/rex/commentry.lua` from your Rex `init.lua`.
The actions extend Rex's PATH with `~/.local/bin`, `REX_BIN_DIR` or the managed
macOS Rex install directory, and the standard Homebrew directories. This makes
Commentry's nested `rex` and `nvim` commands available even when Rex was launched
without your shell's PATH:


```lua
dofile("/path/to/commentry.nvim/integrations/rex/commentry.lua")
rex.bind("ctrl+a>a", "commentry_capture")
rex.bind("ctrl+a>shift+a", "commentry_new")
rex.bind("ctrl+a>i", "commentry_inbox")
```

The actions also appear in Rex's command palette. `commentry_capture` snapshots
the macOS clipboard immediately, infers the project from the originating pane's
directory, and opens a temporary **New comment** tab. The tab shows the
captured text above a multiline editor. `Ctrl-p` changes the project, `Ctrl-s`
saves, `Ctrl-d` saves and queues, and normal-mode `q` or `:q` cancels. Saving or
cancelling returns to the originating tab. Failed saves retain the draft.
If sending fails after saving, the editor stays open with delivery guidance.
`Ctrl-s` closes the saved capture. Inspect the inbox before retrying delivery.
`commentry_new` opens the same editor without a clipboard attachment. Both
standalone composers save to the original inbox (v1), even from a bound
checkout. Find those captures with `:Commentry inbox all`. For a bound v2
capture, use `:Commentry capture-text +` or `:Commentry new-thread` in Neovim.
`commentry_inbox` reuses Neovim in the current pane or an immediately adjacent
pane on either side in the same Rex window. Otherwise it creates a pane to the
right and starts Neovim there. Existing editors receive the inbox through RPC
when available. Editors without a listener receive a Normal-mode command.
Both paths preserve unsaved buffers
and their working directory.
Invoking from a recognized agent pane selects that existing agent for the
project inbox, without submitting pending requests. The equivalent shell
command is `commentry rex inbox`.
The editor uses your normal Neovim configuration and theme.
The Lua entry point also accepts an explicit project with
`require("commentry.inbox").open(nil, { project = "/path/to/project" })`.

From a shell, use `commentry capture --project .`, or add `--empty` for a
standalone conversation. `commentry rex capture` opens a temporary tab when
`REX_SESSION` and `REX_BLOCK` identify the origin. `--client` selects the Rex
app explicitly when needed. The `rex` executable must be on PATH.
This first capture integration is local to macOS and uses Neovim 0.10+ as its
editor. The Rex keybind applies while Rex is focused; it is not an OS-wide hotkey.

The list shows titles above compact location/status labels. Diffs show original
and current line numbers with theme-linked addition and deletion highlights.
Conversations emphasize authors and message bodies; detailed provenance is
available through `i`. Surrounding code expands from four to sixteen lines
with `e`. Highlight groups use the `CommentryInbox` prefix and inherit the
active colorscheme.

In the original inbox (v1), file captures preserve the entire buffer, including
unsaved changes. Bound workspace captures save the selected range and nearby
displayed text. Both keep available Git provenance.
The source pane compares the surrounding region with the current buffer or
file. Changes above the selected region are accounted for. When the selected
code changes, the thread remains in the list with an `Outdated` label and an
explicitly approximate diff. Missing files retain the original excerpt.
Original captures remain in the Original context section. Resolution and location state
are independent. Complex moves can require an agent-authored comparison.

Projects use the canonical Git worktree root, or the containing directory
outside Git. Inbox scope is project-wide across branches. Captured branch
information is provenance, not a filter. Separate worktrees currently have
separate project scopes.

### Shell access

Use the Executor CLI for inbox operations. Discover the deployed tool paths with
`executor search --namespace commentry`. Pass JSON inline or on stdin:

```sh
executor call tools.commentry.list --input '{"project":"/absolute/project/path"}'
executor call tools.commentry.read --input '{"thread":"t-THREAD"}'
executor call tools.commentry.reply --input-file - <<'JSON'
{"thread":"t-THREAD","author":"Agent","body":"Here is the answer.","request_id":"reply-42"}
JSON
executor call tools.commentry.changes --input '{"cursor":0}'
```

For a completed call, check `execution.ok` and `execution.value.ok` before
reading `execution.value.value`. A paused execution returns its request ID
for `executor resume`. Save the cursor from `changes` to resume reading
committed activity. Neovim polls the revision while the inbox is idle.

The existing editor inbox uses `tools.commentry.rpc` for actions such as
saving a pending comment, editing it and staging a request. For example:

```sh
executor call tools.commentry.rpc --input '{"action":"queue","thread":"t-THREAD"}'
commentry agent --project . dispatch --thread t-THREAD --queue-id e-REQUEST
```

Use the saved request ID from the first call in the local dispatch. New clients
can use the [conversation API v2](integrations/executor/README.md#conversation-api-v2)
for shared state.

To install the local runtime CLI from source, set up the development tools
below, then run `mise run install-commentry`. The checked build compares the
executable on PATH with the current build. `commentry context` resolves the
canonical local project and runtime data directory. `--directory` and
`COMMENTRY_INBOX_DIR` select local runtime data such as the Pi receiver context.

## Install

Required:

- Neovim 0.10+
- [`nui.nvim`](https://github.com/MunifTanjim/nui.nvim) for padded, resizable popups
- The official Executor CLI on PATH, signed in with `executor login --host ORIGIN`
- The local Commentry CLI on PATH for capture and agent controls
- The Commentry Executor app

Optional integrations:

- `diffview.nvim` for reviewing Git changes and capturing either diff side
- `snacks.nvim` for fuzzy conversation search with Markdown previews. Without it,
  conversation search uses your configured `vim.ui.select` provider
- Rex for clipboard capture and delivery to an existing coding agent

```lua
{
  "corymhall/commentry.nvim",
  dependencies = { "MunifTanjim/nui.nvim" },
  opts = {},
}
```

## Setup

```lua
require("commentry").setup({
  diffview = {
    enabled = true,
    auto_attach = true,
    comment_cards = { max_width = 76, max_body_lines = 6, show_markers = true },
    comment_ranges = { enabled = true, line_highlight = true },
  },
  keymaps = {
    add_comment = "mc",
    add_range_comment = "mc",
    list_comments = "ml",
  },
})
```

## Diffview

`:Commentry open` opens Diffview for local changes. Arguments pass through to
Diffview, for example `:Commentry open main...HEAD`. Direct `:DiffviewOpen`
usage also attaches Commentry when `auto_attach` is enabled.

`mc` opens the inbox composer for the current line. In Visual mode it captures
the selected range. `Ctrl-s` saves directly to the project inbox. The saved
source contains the displayed side's text, path and revision, including base
versions, staged changes, renamed paths and deleted files. It never captures
Diffview's scratch-buffer name as a path. Empty and binary sides cannot be
commented on.

Inbox threads show persistent boxed multiline comment cards below matching
diff lines, with start/end gutter marks and subtle range highlighting. Cards
follow the latest reply. `gC` opens the thread at
the cursor, or offers a choice when several threads overlap. `ml` opens the
project inbox, where replies, read state, resolution and Rex delivery work the
same as any other conversation. Comments on changed or deleted code remain in
the inbox with their original source.

### Global keymaps

Calling `setup()` installs these mappings in normal buffers and Diffview.
Set `vim.g.mapleader` before calling `setup()`.

| Action in `global_keymaps` | Default | Mode |
| --- | --- | --- |
| `add_comment` | `<leader>cc` | Normal, comment on current line |
| `add_range_comment` | `<leader>cc` | Visual, comment on selected lines |
| `edit_comment` | `<leader>ce` | Normal, edit pending comment at cursor |
| `new_thread` | `<leader>cn` | Normal, new unanchored project thread |
| `inbox` | `<leader>ci` | Normal, project inbox |
| `unread` | `<leader>cu` | Normal, project unread inbox |
| `all_projects` | `<leader>ca` | Normal, inbox across all projects |
| `clipboard` | `<leader>cp` | Normal, comment on clipboard text |
| `open_diff` | `<leader>cd` | Normal, open Diffview |

Override individual keys or use an empty string to disable them:

```lua
require("commentry").setup({
  global_keymaps = {
    inbox = "<leader>ci",
    clipboard = "",
  },
})
```

Existing mappings are preserved with a warning. Repeating `setup()` removes
old mappings owned by Commentry before applying the new configuration.
Mappings have descriptions for keymap discovery tools such as which-key,
without requiring a dependency. Inbox-local keys are unchanged.

Use `<leader>ce` or `:Commentry edit` on a commented line to edit an unsent
comment's text. This works at the start or anywhere within its range, in normal
buffers and Diffview. Overlapping threads offer a picker. The original range
and capture stay unchanged. Sent comments use replies instead.

Comments on ordinary file buffers also show persistent cards and range marks.
They refresh after saving a comment and follow unchanged code through unsaved
edits. Use `gC` at a marked line to open its conversation. Resolved threads are
hidden unless selected in the inbox. Card appearance uses the same
`diffview.comment_cards` and `diffview.comment_ranges` settings on both surfaces.

### Diffview keymap configuration

The existing `keymaps` options remain optional buffer-local shortcuts.

| Action | Default | Mode |
| --- | --- | --- |
| `add_comment` | `mc` | Normal |
| `add_range_comment` | `mc` | Visual |
| `list_comments` | `ml` | Normal |

Each mapping can be changed or disabled with an empty string. Mappings attach
only to Diffview file buffers. `gC` opens an inbox conversation at the cursor.
Set `diffview.auto_attach = false` to disable automatic Diffview integration.
`comment_cards` controls card width, visible body lines and compact line labels.
Long comments show a continuation hint. `gC` opens their full conversation.
`comment_ranges` controls gutter rails and line highlighting. All decorations
use highlight links from your theme.

### Removed draft workflow

The branch-scoped `commentry.json` review store, draft picker, comment types,
reviewed-file tracking, export and Sidekick handoff have been removed. Existing
files under `~/.commentry` are left untouched and are no longer loaded. There
is no automatic import. All new comments go through the shared inbox backend.

## Commands

- `:Commentry inbox [all|unread|read|open|resolved|queued]` opens the inbox.
- `:Commentry inbox bind` selects a workspace project for the checkout; `:Commentry inbox unbind` clears the local choice.
- `:Commentry inbox <thread-id>` opens a workspace conversation in a bound checkout.
- `:Commentry comment` captures a line or command range, including Diffview.
- `:Commentry edit` edits a pending comment at the cursor.
- `:Commentry capture-text [register]` comments on copied text.
- `:Commentry new-thread` creates an unanchored project conversation.
- `:Commentry open [arguments]` opens Diffview.
- `:Commentry diagnostics` shows logging, inbox connection and Diffview state.
- `:Commentry help` opens the vimdoc.

## Development

- Install development tools: `mise install`, then `mise run setup_executor`
- Format Lua, Go and TypeScript: `mise run format`
- Lint Lua, Go and TypeScript: `mise run lint`
- Run Lua, Go, Executor SQLite and Pi receiver tests: `mise run test`
- Validate docs: `mise run docs`
- Full local checks: `mise run ci`
- Build the standalone Go CLI: `mise run build`
- Run its help: `mise run run -- --help`
- Install it to `~/.local/bin/commentry`: `mise run install-commentry`
- First release checklist: `docs/release-checklist.md`
- Canonical feature/design plans: `docs/plans/`
- Legacy Speckit archive (read-only history): `docs/archive/speckit/`

The Executor app owns the configured inbox database and inbox operations.
Executor's CLI owns sign-in and MCP transport. The local Go CLI owns capture,
project discovery, Rex integration and native agent delivery.
Go tooling is adapted from `~/personal/evaler`,
including Go 1.26.5, golangci-lint v2, its lint and formatter rules, hk 1.55,
and the Cobra/Viper skill in `.agents/skills/cobra-viper`.
The Executor app pins its `apps` framework version and uses synchronous SQL
transactions. Viper is not needed yet. The Lua, Go and Pi runtime tests call
the real app through an offline Executor CLI fixture with isolated SQLite.
Set up the pinned tools before running the tests, including the ones run by
`mise run build` and `mise run install-commentry`. Use `mise run build_go` to
compile the CLI without checks.

Use `mise run format_go`, `mise run lint_go`, and `mise run test_go` for Go-only
work. `mise run lint:fix` applies Go lint fixes through hk. Install the optional
git hooks with `mise exec -- hk install`.

## Troubleshooting

- Backend missing or unavailable. Install `commentry` on PATH, or build with
  `mise run build` and add the checkout's `bin/` directory to PATH. Configure
  the Executor connection, then run `:checkhealth commentry`.
- A captured location moved or disappeared. The thread remains in the inbox.
  Its saved source is immutable. Agents can attach current code or a focused
  comparison without losing the discussion.
- A Diffview mapping is missing. Check `diffview.enabled`, `auto_attach` and
  the configured key. Empty or binary diff sides cannot accept file comments.
- Agent delivery fails. Use the inbox agent picker to attach an existing Rex
  agent pane. The inbox retains the saved conversation and delivery status.
