# Executor and client ownership

Executor exposes the shared Commentry contract through MCP. Neovim, Pi, a web
UI and agents can present different workflows over the same durable records.

## Executor and the MCP contract

- Own shared state, access control and durable IDs for projects, conversations,
  evidence, participants, requests and session references. Authorize each
  operation against the authenticated caller's access.
- Keep original evidence immutable. Store revisions and anchors so any client
  can recover the exact evidence a discussion or request used.
- Enforce shared state transitions at the API, including read acknowledgement,
  resolution, assignment, claims, leases and completion. Keep human read
  position, conversation resolution and work progress independent.
- Commit a mutation with its change records and any retry receipt in one
  transaction. Expose stable cursors for catching up and idempotency keys for
  retryable writes. Let a reader acknowledge the version it displayed.
- Store session references and durable activity so another client can find the
  same conversation and identify the runtime that can continue its work.
  A session reference identifies a harness, host and session when available.

## Clients and runtime hosts

- Own presentation, navigation, keybindings, window layout, local preferences
  and disposable caches. A client can poll the change feed or expose a watch
  stream over it.
- Read the clipboard, editor, worktree and Git state on the device that has
  them. Send the captured bytes and provenance through MCP. Resolve a local
  checkout path on its host. Use stable project IDs in the v2 API.
- Discover, verify, focus and resume sessions where they run. Treat live process
  state, terminal I/O and private sockets as host capabilities. A host claims
  saved work before invoking a local runtime. Report acknowledgement and
  completion to Executor.
- Keep transport acceptance, agent acknowledgement and a saved answer distinct.
  Inspect the existing session before retrying an uncertain submission. Resume
  a paused Executor call using its request ID. Reuse the same idempotency key
  when retrying an API write with a known receipt contract.

## Command boundary

The MCP tool contract applies to every frontend. The official `executor` CLI
owns sign-in. Pi and Neovim each launch a private `commentry executor-client`
process for their bound inbox. It uses the official Go MCP SDK and reuses one
`executor mcp` bridge with the same sign-in as one-shot calls. The helper
closes with its frontend; no daemon or cross-frontend connection is shared.
Other frontends can use Executor's interface for their environment.

The helper speaks newline-delimited JSON on stdin/stdout. One call looks like
`{"id":1,"method":"call","tool":"v2.inbox.open","input":{"workspace":"WORKSPACE","project_id":"PROJECT"}}`
and returns the same `id` with a decoded `result` or an `error`. The `cancel`
method identifies a pending call by `id`. The helper may
emit a separate `prompt` with `prompt_id`; the UI replies with, for example,
`{"method":"answer","prompt_id":1,"answer":{"action":"accept"}}`. The helper handles
MCP cancellation and resumes a paused call on its original connection.
It reconnects for later calls only; it never replays an interrupted write.

Use `commentry` for local project context, capture, Rex and agent delivery.
A local command can coordinate state and a local effect when both are
required. For saved workspace work, use `commentry agent inbox-v2 --workspace
WORKSPACE --project-id PROJECT --action dispatch` in the bound checkout on the
agent's host. The Executor app records the claim, and the host submits it to
its selected runtime. The targeted `agent dispatch --thread THREAD --queue-id
REQUEST` command is for v1 only.

Both Pi and Neovim use `v2.inbox.open` from the
[conversation API v2](../integrations/executor/README.md#conversation-api-v2).
Executor assembles the first catalog page, viewer, and optional selected
history in one read. Clients own the selection, cache, and refresh timing.
Irrelevant workspace activity can advance a client's cursor without refetching
its catalog. A separate content revision lets clients reuse messages and
evidence across read and delivery updates.
Neovim applies the catalog independently of selected history. A new selection
stops paging obsolete history. It acknowledges only displayed history and
evidence. Normal files and Diffview share one card cache. Incremental reads
refresh affected visible paths; other affected paths load when entered. Text
changes reposition cached cards without querying Executor.
Neovim encodes code selections as anchors into immutable excerpts. It can record a verified
Git blob and commit for wider context, and saves intersecting Diffview hunks
as a second evidence anchor. Clients resolve Git pointers locally; Executor
stores the saved excerpt and provenance without reading a repository. Pending
drafts and explicit unread flags are shared workspace state.

Pi and the Go host use `v2.requests.send_batch` and `v2.requests.claim_batch`
for Send All. Each mutation commits a bounded chunk with one retry receipt.
The app owns routing and leases; the host verifies and submits to the local
runtime. Ordinary batches never replace an active attempt, even after expiry.
Staging pages candidates and reports whether existing requests are already
claimed. Pi continues after known item rejections and stops on uncertain calls
or native submission.
The Go host reuses the shared MCP client for automatic sign-in; when prompts
may be needed or the mode is unknown it uses the official CLI so its normal
approval/resume path remains available. This choice happens before the first
app request, never as an automatic retry. If a claim pauses, the host saves a
local continuation. Run the printed `agent inbox-v2 --action resume-claim`
command on the same host. It includes the original checkout, data directory,
and workspace binding; the selected runtime must still match. For native Pi,
the host probes the logical conversation before it claims and pins that ID
through approval and submission. If the process changes conversations, stop
and inspect the saved work before an explicit handoff. Old native
continuations without a logical session ID cannot be resumed safely. Complete
browser approval first, or explicitly supply
`--approve` for a non-browser approval. Do not run `executor resume` separately
for a paused claim: it cannot submit the resulting receipt to the local agent.

The editor captures bytes and Git provenance; `v2.threads.capture` saves the
thread, artifacts, anchors and receipt atomically. No frontend assembles that
transaction or embeds captured bytes in Executor program source.

The host adapter uses `commentry agent inbox-v2` for native delivery.
Neovim rechecks delivery at the next poll after a reported
lease deadline. An explicit retry matches the expired attempt and claims the
same saved work again. Agent selection is shared with the original local
controls; attaching from a bound inbox does not dispatch original requests.
Agents fetch and finish a `COMMENTRY_BATCH_V2` delivery through the v2 API.

Pi's `/threads` view reads the same local project binding as Neovim and
caches recent history per thread in memory for that binding. Navigation can load history without
refreshing the catalog. A Pi turn settling can nudge the change-feed check;
lease deadlines still require a catalog check without a new change record.
The session view is a local filter over the shared project inbox, based on
thread references saved in the Pi session. Pi saves and claims v2 requests addressed
explicitly to the current session, then hands one batch of notices to Pi's
native input queue. It does not change the project's selected Rex agent.
The Pi UI keeps drafts local to the workspace binding and layout local to the
Pi session. Only explicit saves write messages. The explicit mark-read key
acknowledges the whole thread version, including evidence Pi does not render.
An ambiguous native submission retains its claim; the UI does not paste or
replay the notification.

## v1 compatibility boundary

Build new clients and workflows on the v2 workspace API. v1 remains supported
for unbound and all-project Neovim inboxes, named inboxes, the original Pi
`commentry` tool, and their existing delivery and review links. Maintain those
contracts and fix regressions, but do not build parallel versions of new v2
workflows or dual-write discussions. A checkout binding changes which inbox
opens; it never moves, copies, merges, or deletes history.

Retirement is a separate operator-controlled migration, not part of deploying
v2 tools. The replacement must cover cross-project named scopes and all-project
visibility; v2 collections can group threads within a workspace, but do not
by themselves replace cross-workspace access. A migration must inventory and
map project, actor, and record IDs, preserve original evidence and revisions,
read positions and resolution, and drain or explicitly hand off outstanding
work. Verify a staged copy and old-link mapping before opting any workspace in,
then retain the original for reconciliation and rollback. Until those conditions
hold, v1 is the intentional compatibility path.
