---
name: commentry
description: Reference for the Commentry API, including inbox sync, threads, captures, batch publication, and COMMENTRY_BATCH deliveries.
---

# Commentry API

## Connect and scope calls

Use Executor to discover tools and schemas under `commentry.inbox`,
`commentry.threads`, and `commentry.deliveries`. Discover related tools
together. A `COMMENTRY_BATCH` notice supplies `thread_id`, `delivery_id`, and
`generation` for each item. Use those values as supplied.

Check the outer result's `status`, `execution.ok`, and each tool result's `ok`
before reading its value. If discovery does not return the app, check
`unavailableApps`. Resume paused calls; do not replay them.

Every write tool takes a caller-generated durable `key`. For a retry after an
unknown result, reuse the same operation, key, and payload within the 30-day
retention window. Changing the operation or payload with an active key fails.

## Inbox and threads

| Operation | Tool |
| --- | --- |
| Sync threads for a worktree, project, global, or all scopes | `inbox.sync` |
| Read one thread summary, messages, and captures | `inbox.thread` |
| Read file-backed captures for a worktree or project | `inbox.locations` |
| Page committed changes after a sequence cursor | `inbox.changes` |
| Create one thread or batch-publish up to 25 threads | `threads.create` |
| Update title and opening message of a draft thread | `threads.edit_draft` |
| Discard a draft thread without deleting captures | `threads.discard_draft` |
| Append an immutable message and optional captures | `threads.reply` |
| Advance `seen_seq` or toggle explicit unread state | `threads.read_state` |
| Mark a thread resolved or reopen it | `threads.resolve` |
| Move a thread across scopes and/or update its tags | `threads.organize` |

For `inbox.sync`, scope by `worktree_key` (with `repo_key`), `project_id`,
`worktree_id`, `scope: "global"`, or `scope: "all"`. Pass `unassigned_only: true`
with `project` or `all` scope to list threads not yet assigned to a worktree
(e.g. a project backlog), and pass `tag` or `tags` for AND-matched tag views.
Supply `after` for quiet-poll `unchanged` checks and `thread_id` +
`known_content_seq` to prefetch messages and captures only when content changed.
`threads.create` accepts optional `tags` (lowercase slugs
`^[a-z0-9][a-z0-9_-]{0,31}$`), creates a global thread when `global: true` or
target fields are omitted, creates a project-unassigned thread when
`project_only: true` is passed with `checkout` (or `project_id` without
`worktree_id`), and auto-provisions projects and worktrees when `checkout`
(`repo_key`, `worktree_key`, `name`) is passed. See
[Batch publication](references/reviews.md) for creating multiple threads in one
transaction.

Use `threads.organize` to move a thread between `global`, project-unassigned
(`project_id` or `checkout` with `project_only: true`), and a worktree
(`worktree_id` or `checkout`), and/or to update tags (`tags`, `add_tags`,
`remove_tags`). When handling a delivered backlog or global thread that asks
for a new worktree, create the Git worktree locally, then call
`threads.organize` with the new worktree's `checkout` (and optional tag updates
such as `remove_tags: ["backlog"]`) before finishing with `deliveries.finish`;
generation and snapshot fencing stay intact across the move.

For ordinary agent-authored writes through Executor, pass `agent_runtime` at
the top level on `threads.create` or `threads.reply`. Use a lowercase harness
slug such as `pi`, `codex`, or `agy`, or `agent` if unknown. Reading and
posting do not advance the human's read state or resolve the thread.

## Delivered work protocol (`COMMENTRY_BATCH`)

For each item in a `COMMENTRY_BATCH` notice:

1. Call `deliveries.ack` with `delivery_id`, `generation`, and a durable `key`
   before acting. This transitions `sent` to `working` and returns the
   delivery, thread summary, pinned thread messages, and captures in one call.
   Stop if acknowledgement fails due to a stale generation or inactive
   delivery. Use `deliveries.get` only when you need to inspect a delivery
   without acknowledging it.
2. Save your answer with `deliveries.finish` using `delivery_id`, `generation`,
   `body`, optional `harness`, and a durable `key`. This saves the agent reply
   and completes the delivery atomically while leaving captures, read state,
   and thread resolution unchanged.

Repeated notices can refer to the same `(delivery_id, generation)`. A higher
generation means the delivery was resent or overwritten; check for prior
effects before repeating side effects.

## Captures and provenance

Captures are immutable (`file`, `diff`, `text`, or `quote`) and store
content-addressed payloads alongside optional `path`, `first_line`,
`start_offset`/`end_offset` (Unicode code-point offsets into text data), and
`provenance` JSON.

Read saved excerpts and patches before using Git provenance for wider context.
Verified Git blob or commit hashes in `provenance` can identify wider context
in the matching repository, while branch, HEAD, and index references describe
only a baseline and cannot reconstruct unsaved text.

Session discovery, target selection, and native queue or steer submission are
local host operations (`commentry agent`). The Executor app does not launch
agent sessions.
