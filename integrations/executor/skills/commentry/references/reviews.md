# Batch publication

`v2.threads.publish` creates 1 to 25 threads in one transaction.

1. Discover the live tool schema. Supply the workspace, optional identity,
   durable `key`, and `items`. For direct agent calls, include one
   `agent_runtime` at the top level.
2. Each item requires a unique `item_key` within the batch and a `title`.
   Supply destination fields, an opening message, and existing anchor IDs as
   needed. To add a message to an existing thread instead, use
   `v2.messages.post`.
3. Match the returned item receipts to the supplied `item_key` values. Each
   receipt contains the created thread ID and a cursor. If the response is
   lost, retry with the same key and payload.
4. If separate comparisons are part of the operation, call
   `v2.comparisons.create` after publication and check those results
   separately. They are not part of the publication transaction.
