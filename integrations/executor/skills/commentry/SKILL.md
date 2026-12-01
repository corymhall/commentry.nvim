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
| Sync threads for a worktree, project, or all projects | `inbox.sync` |
| Read one thread summary, messages, and captures | `inbox.thread` |
| Read file-backed captures for a worktree or project | `inbox.locations` |
| Page committed changes after a sequence cursor | `inbox.changes` |
| Create one thread or batch-publish up to 25 threads | `threads.create` |
| Update title and opening message of a draft thread | `threads.edit_draft` |
| Discard a draft thread without deleting captures | `threads.discard_draft` |
| Append an immutable message and optional captures | `threads.reply` |
| Advance `seen_seq` or toggle explicit unread state | `threads.read_state` |
| Mark a thread resolved or reopen it | `threads.resolve` |

For `inbox.sync`, scope by `worktree_key` (with `repo_key`), `project_id`,
`worktree_id`, or `scope: "all"`. Supply `after` for quiet-poll `unchanged`
checks and `thread_id` + `known_content_seq` to prefetch messages and captures
only when content changed. Pass `checkout` (`repo_key`, `worktree_key`, `name`)
to `threads.create` to auto-provision projects and worktrees. See
[Batch publication](references/reviews.md) for creating multiple threads in one
transaction.

For ordinary agent-authored writes through Executor, pass `agent_runtime` at
the top level on `threads.create` or `threads.reply`. Use a lowercase harness
slug such as `pi` or `codex`, or `agent` if unknown. Reading and posting do not
advance the human's read state or resolve the thread.

## Delivered work protocol (`COMMENTRY_BATCH`)

For each item in a `COMMENTRY_BATCH` notice:

1. Call `deliveries.get` with `delivery_id`. This returns the delivery, thread
   summary, pinned thread messages, and captures in one call. Continue only if
   `delivery.state` is `sent` or `working` and `delivery.generation` matches
   the notice's `generation`.
2. Call `deliveries.ack` with `delivery_id`, `generation`, and a durable `key`
   before acting. This transitions `sent` to `working` for UI feedback. Stop if
   acknowledgement fails due to a stale generation or inactive delivery.
3. Save your answer with `deliveries.finish` using `delivery_id`, `generation`,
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
