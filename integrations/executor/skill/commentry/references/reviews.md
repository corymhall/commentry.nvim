# Batch publication

`threads.create` creates 1 to 25 threads in one transaction when `items` is
supplied.

1. Discover the live `commentry.threads.create` schema. Supply a durable `key`,
   optional top-level `checkout` (or `project_id` and optional `worktree_id`),
   optional `agent_runtime`, and `items`.
2. Each item requires a unique `item_key` within the batch and a `title`.
   Supply `body`, `draft`, per-item `checkout` or `project_id`, `origin_thread_id`,
   and inline `captures` as needed. To add a message to an existing thread
   instead, use `threads.reply`.
3. Match the returned item entries to the supplied `item_key` values. Each
   entry contains the created `thread`, `message_id`, `capture_ids`,
   `project_id`, and `worktree_id`. If the response is lost, retry with the
   same `key` and payload within 30 days to recover the original receipt.
