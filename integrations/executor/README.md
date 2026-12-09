# Commentry Executor app

The Commentry app is an Executor Apps V2 (`apps@2.0.0-next.4`, `effect@4.1.6`)
Effect program that stores conversations, captures, and deliveries in
Executor's SQLite database. Local clients capture editor and Git metadata and
deliver work to coding agents. See
[Executor and client ownership](../../docs/backend-architecture.md).

## Develop and deploy

From the repository root, run:

```sh
mise run setup_executor
mise run lint_executor
mise run test_executor
```

The tests run against isolated SQLite databases via `apps/testing`. Deploy a
clean bundle of this directory (excluding `node_modules`, `README.md`,
`tsconfig.json`, credentials, test fixtures, or lockfiles) to an Executor host
with Apps V2 enabled (`EXECUTOR_APPS_PLATFORM=true`):

```sh
executor apps create --host https://YOUR_EXECUTOR --name "Commentry" --files <stage-dir>
executor apps deploy --host https://YOUR_EXECUTOR --app <app-id> --files <stage-dir>
```

Executor does not support upgrading an existing V1 app to Apps V2 in place
(`FormatTaken`). When cutting over a host that already runs V1 `commentry`,
remove the V1 app first (`tools.executor.apps.remove`) before creating and
deploying the V2 app under the `commentry` slug, or target a separate host via
`commentry host set`.

A Git commit does not deploy the app. On Apps V2, `activeVersion` is `null`;
check `hostDeployment` in `executor apps list` to confirm the active deployment.
Never edit an applied migration (`migrations/0001_schema.sql`) after
deployment; always append a new numbered migration and keep all applied
migrations in the deployment bundle. Any future table-rebuild migration must use
`PRAGMA defer_foreign_keys = ON` (never `PRAGMA foreign_keys = OFF`, which is a
no-op inside a Durable Object SQLite transaction).

Migration `0001_schema.sql` creates 10 `STRICT` tables (`projects`, `worktrees`,
`threads`, `thread_tags`, `messages`, `blobs`, `captures`, `deliveries`,
`changes`, `receipts`) with nullable `threads.project_id` for global threads
and `deliveries.snapshot_seq`.

## Access and API

Commentry is single-owner and relies directly on Executor's authenticated user
or org (all routes and MCP calls are private by default with no `Access.declare`
public paths). Discover the 17 tools and schemas under `commentry.inbox`,
`commentry.threads`, and `commentry.deliveries` with `executor search`. See the
[Commentry skill](skill/commentry/SKILL.md) for conversation, capture, and
delivery workflows.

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
