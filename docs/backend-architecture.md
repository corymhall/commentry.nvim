# Executor and client ownership

Executor exposes the shared Commentry contract through MCP. Neovim, Pi, a web
or phone UI, and coding agents can present different workflows over the same
durable records.

## Executor and the MCP contract

- Single-owner authentication: rely directly on Executor's authenticated user or
  org (`requirements = {}`). Do not maintain separate workspace, membership, or
  RBAC layers inside the Commentry app.
- Compact schema and API: 9 `STRICT` SQLite tables (`projects`, `worktrees`,
  `threads`, `messages`, `blobs`, `captures`, `deliveries`, `changes`,
  `receipts`) and 16 unversioned MCP tools across three namespaces:
  - `commentry.inbox`: `sync`, `thread`, `locations`, `changes`
  - `commentry.threads`: `create`, `edit_draft`, `discard_draft`, `reply`,
    `read_state`, `resolve`
  - `commentry.deliveries`: `send`, `deliver_queued`, `cancel`, `get`, `ack`,
    `finish`
- Immutable captures and sent messages: store content-addressed `blobs` (up to
  256 KiB each, 4 MiB total raw capture bytes per thread) and immutable
  `captures` (`file`, `diff`, `text`, `quote`) holding excerpts, line or offset
  ranges, and plain-object Git provenance JSON so agents can reconstruct wider
  context without storing whole files. Draft threads (`status = 'draft'`) may
  be edited or discarded until first send; sent messages and captures are
  immutable.
- Independent thread state: keep human read position (`seen_seq`,
  `unread_override`), thread status (`draft`, `open`, `resolved`, `discarded`),
  and delivery progress (`queued`, `sent`, `working`, `completed`, `canceled`)
  separate.
- Lease-free delivery with generation and snapshot fencing: one open delivery
  per thread, fenced by a monotonic `generation` counter (no leases, expiry
  timers, or claim-handoff tables). Sending or delivering queued work records
  `snapshot_seq` so `deliveries.ack` and `deliveries.get` pin reads to the
  thread state at delivery time even if later replies arrive; explicit
  `thread_id`/`thread_ids` sends enforce the requested scope and
  `include_drafts`. Sending to an active agent bumps `generation` and overwrites
  any prior open delivery cleanly. Agents acknowledge `(delivery_id,
  generation)` (`sent` -> `working`) and receive the delivery, its pinned
  messages, and its captures in one `deliveries.ack` call (`deliveries.get`
  remains available for read-only inspection), then atomically save their answer
  and mark `completed` with `deliveries.finish`. `deliveries.cancel` also fences
  on `generation` when supplied. Stale generations are rejected.
- Transactional atomicity: commit every write with its `changes` rows and its
  30-day idempotency `receipts` row in one transaction. `inbox.sync` supports
  `worktree`, `project`, and `all` scopes with O(1) quiet-poll `after` cursor
  short-circuits and optional thread prefetching.
- Display-only authorship metadata: agents pass `agent_runtime` on
  `threads.create` or `threads.reply` and `harness` on `deliveries.finish`.
  Authorship labels are display metadata, not credentials.

## Clients and runtime hosts

- Thin, modular frontends (Neovim plugin, Pi extension, future web or phone UI)
  own presentation, navigation, keybindings, window layout, local preferences,
  and disposable caches. In project-scope views, frontends pass `worktree_key`
  on `inbox.sync` to identify the local checkout and treat sibling-worktree
  threads as foreign/read-only for local file jumps, live diffs, and agent
  delivery.
- Single Executor transport everywhere: `commentry executor-client` is the sole
  persistent warm stdio-to-`executor mcp` bridge in the repository, handling
  interactive approvals and elicitation. Frontends call
  `commentry.{inbox,threads,deliveries}.*` exclusively through it.
- Pure-local Go host (`commentry`): makes zero Executor calls outside
  `executor-client` and stores local state in `COMMENTRY_INBOX_DIR`, falling
  back to `$XDG_STATE_HOME/commentry/` then `~/.local/state/commentry`
  (independent of `$NVIM_APPNAME`), serializing read-modify-rename writes to
  `overrides.json` and `targets.json` with advisory file locks:
  - `commentry scope` (`bind`, `unbind`) resolves canonical checkout paths,
    normalized Git `repo_key`/`worktree_key`/`name`, and explicit user
    overrides in `overrides.json`.
  - `commentry agent` (`list`, `status`, `select`, `detach`, `focus`,
    `deliver`, `link-agy`, `sync-agy-hook`) manages per-worktree targets in
    `targets.json` and PID-keyed `0600` agy hand-over links in `agy-links/`,
    submitting `COMMENTRY_BATCH` notices through pluggable `agent.Harness`
    adapters (Pi native Unix socket via `pibridge`, Antigravity native
    `agentapi` via `agybridge` with first-send Rex bootstrap for unlinked panes,
    and Rex terminal panes via `rex`). New harnesses must stay pure-local, fail
    closed as `offline` with an empty session on inspect failure, verify
    expected target and session identity before submitting, and never fall back
    from native transport errors to terminal paste.
- Keep transport acceptance, agent acknowledgement (`working`), and a saved
  answer (`completed`) distinct. Inspect the target session before resending an
  uncertain submission. Resume paused Executor calls rather than replaying
  them, and reuse the same `key` and payload when retrying a write whose result
  was lost.

## Runtime boundary

The official `executor` CLI owns sign-in. Local frontends capture editor and
Git state, talk to Executor through `commentry executor-client`, and use the
pure-local `commentry scope` and `commentry agent` commands for checkout keys,
overrides, agent discovery, and `COMMENTRY_BATCH` delivery.
