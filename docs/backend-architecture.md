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

The MCP tool contract applies to every frontend. Shell users and the current
local clients use the official `executor` CLI for sign-in, tool discovery and
invocation. Other frontends can use Executor's interface for their environment.

Use `commentry` for local project context, capture, Rex and agent delivery.
A local command can coordinate state and a local effect when both are
required. Save a request through MCP, then use `commentry agent dispatch`
with its thread and request IDs on the agent's host. The Executor app validates
and records the claim, and the host submits it to the selected runtime.

For a bound checkout, Neovim's regular project inbox uses the
[conversation API v2](../integrations/executor/README.md#conversation-api-v2).
It loads thread summaries separately from selected history and evidence, keeps
an incremental cursor, and acknowledges only displayed history. Neovim encodes
code selections as anchors into immutable excerpts. It can record a verified
Git blob and commit for wider context, and saves intersecting Diffview hunks
as a second evidence anchor. Clients resolve Git pointers locally; Executor
stores the saved excerpt and provenance without reading a repository. Pending
drafts and explicit unread flags are shared workspace state.

The host adapter uses `commentry agent inbox-v2` for v2 sends, claims, and
native delivery. Neovim rechecks delivery at the next poll after a reported
lease deadline. An explicit retry matches the expired attempt and claims the
same saved work again. Agent selection is shared with the original local
controls; attaching from a bound inbox does not dispatch original requests.
Agents fetch and finish a `COMMENTRY_BATCH_V2` delivery through the v2 API.
Unbound project
inboxes, named inboxes, the all-project legacy view, and Pi's original inbox
tools remain separate. Neither a deploy nor a checkout binding migrates history.

Pi's `/threads` view reads the same local project binding as Neovim. Its
session view is a local filter over the shared project inbox, based on thread
references saved in the Pi session. Pi saves and claims v2 requests addressed
explicitly to the current session, then hands one batch of notices to Pi's
native input queue. It does not change the project's selected Rex agent.
The Pi UI keeps drafts and layout local; only explicit saves write messages.
An ambiguous native submission retains its claim; the UI does not paste or
replay the notification.
