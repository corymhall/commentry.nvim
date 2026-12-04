# Commentry Executor app

The Commentry app stores conversations, captures, and deliveries in Executor's
SQLite database. Local clients capture editor and Git metadata and deliver work
to coding agents. See [Executor and client ownership](../../docs/backend-architecture.md).

## Develop and deploy

From the repository root, run:

```sh
mise run setup_executor
mise run lint_executor
mise run test_executor
```

The tests run against isolated SQLite databases. Deploy a clean bundle of this
directory with Executor app management using the existing app ID. A Git commit
does not deploy the app. Do not upload `node_modules`, `README.md`, credentials,
test fixtures, or lockfiles. Never edit applied migrations (`0001`–`0014`);
always append a new numbered migration and keep all applied migrations in the
deployment bundle.

Migration `0012_clean_schema.sql` drops all retired `v2_*` tables without
migrating history and creates 9 `STRICT` tables (`projects`, `worktrees`,
`threads`, `messages`, `blobs`, `captures`, `deliveries`, `changes`,
`receipts`). Migration `0014_scopes_and_tags.sql` makes `threads.project_id`
nullable for global threads and adds `thread_tags` (10 `STRICT` tables total).
Back up or export any prior data before deploying the cutover.

## Access and API

Commentry is single-owner and relies directly on Executor's authenticated user
or org (`requirements = {}`). Discover the 17 tools and schemas under
`commentry.inbox`, `commentry.threads`, and `commentry.deliveries` with
`executor search`. See the [Commentry skill](skills/commentry/SKILL.md) for
conversation, capture, and delivery workflows.

## Operational constraints

- Every write takes a caller-generated `key`. Retrying with the same operation,
  key, and payload within 30 days replays the original receipt. Reusing an active
  key with a different operation or payload fails.
- Draft threads (`status = 'draft'`) can be edited or discarded until sent. Sent
  messages and captures are immutable.
- Deliveries are fenced by a monotonic `generation`. Sending to an active agent
  bumps `generation` and overwrites any prior open delivery cleanly. Stale
  agents calling `deliveries.ack` or `deliveries.finish` with an older
  `generation` are rejected.
- Mutations, change records, and retry receipts commit in one transaction.
  External delivery to local agent sessions is a separate local host action.
