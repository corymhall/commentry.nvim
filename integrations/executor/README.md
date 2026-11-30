# Commentry Executor app

This app owns the universal inbox in Executor's per-app SQLite database.
Neovim and the Go CLI are clients of the same operations agents call from
Executor codemode. Git capture, source comparisons and Rex delivery stay local.

The source pins the host's `apps` framework version. `migrations/` is the schema;
applied migrations must never be edited. Inbox state and its change cursor are
committed in the same synchronous transaction. No transaction waits on a network
request or terminal operation. A stored thread is subject to Executor's 2 MB
SQLite row limit.

Run `mise run setup_executor` once, then use `mise run lint_executor` and
`mise run test_executor` from the repository root. Tests execute these same
operations against isolated Node SQLite databases without a live Executor.

Deploy this directory with Executor's app-management create/commit/deploy
workflow. Use the existing app ID on updates. A Git commit or saved source alone
does not activate a deployment. Do not upload node_modules, credentials, test
fixtures or lockfiles. The canonical source lives in this repository.

Connect a machine with the official `executor login --host ORIGIN`.
Use `executor search --namespace commentry` to discover tool paths.
Neovim, Pi and the local runtime adapter share the selected Executor host and
sign-in. Use the packaged `commentry` skill for the agent workflow.

Named tools have explicit input and output schemas. The original inbox RPC
tool handles editor actions such as editing pending comments and saving queue
requests. A runtime host invokes local delivery after a queue request is saved.
`finish` completes the supplied claims and preserves thread resolution.

Named cross-project inboxes use optional `inbox` on create, list, changes and
publish, and on publication receipt lookups. `project` remains the originating
project. Project-only queries exclude named inboxes; unscoped queries include all
destinations. Named inboxes do not support agent queueing or delivery. Migration
0003 adds destination indexes and scopes publication receipts by inbox as well as
project and request ID, preserving existing receipts. Deploy this migration and
app together before updating clients. Named inboxes use the existing app access
boundary, not a new cross-account permission model.

Optional acting Pi session metadata is retained in each thread's JSON state as
`session_activity`; no SQL migration is needed. Deploy the updated app before
reloading the native Pi extension to enable automatic attribution. Direct
Executor callers must supply their actual session explicitly. Read-only tools
do not record visits. Existing untagged history stays unknown.

To import a previously exported inbox, call
`executor call tools.commentry.migration.import --input-file inbox-backup.json`.
Imports preserve IDs, timestamps and original captures. A conflicting thread
aborts the batch. Local SQLite is used for isolated tests.

## Conversation API v2

The versioned tools live under `commentry.v2`. Migration
`0004_conversations_v2.sql` installs the conversation tables.
`0005_delivery_receipts_and_recovery.sql` adds expiring empty-poll receipts and
membership recovery history. `0006_inbox_workflow.sql` adds pending drafts,
explicit unread flags and capture provenance without backfilling inbox history.
Start a v2 workspace with `v2.workspaces.create`.
The original inbox tools use Executor app access. An independent Executor app
installation can host shared v2 workspaces apart from a private legacy inbox.
Keep the applied migrations in the deployment bundle when rolling back app code.

### Identity and access

Authorize each client with the same Executor user to access the same
Commentry workspaces. Executor associates that user with a **Commentry
workspace membership** account. The account has zero credential fields.
Commentry derives its public membership fingerprint from the account ID that
Executor assigned during provisioning.

Provision one account for each new caller. With the caller's authenticated
Executor connection, use `appAccounts.userGet` for `commentryIdentity` to
check for an existing link. If one is missing, link an existing account of
that provider or call `appAccounts.userConnect` for that requirement and
submit the returned connection with `accounts.submit`, `method: "executor"`,
and `fields: {}`. The Executor Accounts tab can also complete the empty form.
Once linked, the account follows the user across their Executor clients.

`v2.identities` returns shareable fingerprints for the caller's linked
accounts. Creating a workspace grants the selected identity the owner role.
An owner can add a member by fingerprint with `v2.members.add`. The
`owner`, `member`, and `reader` roles control writes. Readers can update their
own read position. Revocation preserves attribution on existing records.

Use `v2.workspaces.list` to discover available workspaces and actor IDs.
Pass `workspace` to scoped operations. Supply `identity` with the fingerprint
when multiple linked identities belong to that workspace. All references,
including indirect links and historical context, must stay within the same
workspace. Projects and collections organize records inside that boundary.

#### Recover a workspace membership

The Executor app operator can restore access if a linked account record was
replaced. The affected user provisions the new account under their normal
Executor sign-in and reads its fingerprint with `v2.identities`. Verify the
replacement with the affected user. The previous workspace listing provides
the workspace ID, actor ID and previous fingerprint. These values are also in
the `v2_members` table in the deployment's SQLite backup.

Include a single `membership-recovery.json` file at the root of the deployed
app source with those values.

```json
{
  "workspace": "<workspace ID>",
  "actor_id": "<actor ID>",
  "previous_fingerprint": "<previous account fingerprint>",
  "replacement_fingerprint": "<replacement account fingerprint>"
}
```

The signed-in user calls `v2.members.recover` with the workspace and actor IDs.
The app verifies the replacement against the caller's linked accounts and
rebinds the existing actor in one transaction. Its role, authored history,
read positions and conversation write receipts follow that actor. Repeating
the call recovers its original result. Remove the grant file from the app
source and deploy the normal bundle after recovery.

### Operations

| Group | API |
| --- | --- |
| Identity | `identities`, `workspaces.create/list`, `members.me/add/remove/list/recover` |
| Organization | `projects.create/list`, `repositories.create/list`, `collections.create/list` |
| Discussion | `threads.create/capture/publish/get/list/resolve/link/links/collect/attach/anchors/locations/seen/unread/edit_draft/discard_draft` |
| Messages | `messages.post/revise/get/revision/list/recent` |
| Evidence | `artifacts.save/version/versions`, `anchors.create/get/evidence`, `comparisons.create/list` |
| Sessions | `sessions.register/bind/list` |
| Work | `requests.create/send/send_batch/get/list/pending/history/claim/claim_batch/acknowledge/renew/release/finish/cancel/assign/attempts` |
| Sync | `changes` |
| Inbox views | `inbox.open/conversation/evidence` |

Conversation writes use a caller-generated idempotency `key`, scoped to the
workspace and actor. Retry with the same operation, key and payload to
recover the original receipt. Reusing a retained key for different input
fails. Each new claim poll uses a fresh key. An empty poll keeps its receipt
for 60 seconds so a transport retry can recover the empty result. A repeat
after that window can claim eligible work. Changes and receipts commit in the
same transaction as the mutation.

A thread holds the discussion and can appear in multiple collections.
`threads.publish` creates up to 25 separately reviewable threads atomically.
`threads.capture` saves a thread, its captured artifacts, and the immutable
anchors in one mutation. Supply artifact content as input data rather than
interpolating it into a program.
`messages.post` accepts a stable `reply_to` message ID and optional exact
anchors. `messages.revise` checks `expected_revision` and creates a new
revision. Existing anchors still resolve to the earlier revision. Pass
`origin: { thread_id, anchor_id }` to `threads.create` to extract a linked
discussion. Use `threads.links` with `incoming: true` to discover it from its
origin. Set `pending: true` with a first message to save a draft. Its author
can use `threads.edit_draft` or `threads.discard_draft` against its current
revision. Creating its first request checks that revision and ends draft mode
in the same transaction.

`artifacts.save` stores one immutable version. Repository ID, relative path,
revision, base revision, diff side, and first line describe its provenance.
Text and base64 content are supported up to 256 KiB of encoded input per
version. Message bodies and work instructions are bounded to 16 KiB UTF-8.
An anchor points to exactly one version or message revision. Optional
`start` and `end` select a half-open range of zero-based Unicode code points
in text. Comparisons point to an ordered pair of anchors. Metadata reads omit
artifact content. Fetch versions individually or request a bounded evidence page.

New Neovim captures use `text/plain; excerpt=1` for a partial file, including
excerpts starting on line 1. `first_line` locates the saved text and the anchor
selects the exact captured code. In `capture.git`, `exact_blob` and
`exact_commit` are verified pointers when present; `head` and `revision` can
instead describe a working-tree or index baseline. `repository` contains a
credential-free origin identity when available. A `text/x-diff` artifact
with origin `diffview:patch` retains the focused patch and its old and new
paths and Git provenance. Read the saved evidence first. Use the pointers
for extra context only when the corresponding objects are available.

`requests.create` accepts a thread, instructions, and an optional recipient
actor or session. Leaving the recipient empty makes it available for claims.
Steering requires a session recipient. An ordered list of history windows can
include several threads. Each window uses exclusive `after` and inclusive
`through` message positions. By default the request pins the requesting
thread through the current workspace cursor. Pass evidence anchors explicitly.
`requests.history` always uses the revisions present at submission.
Normal `send` and `send_batch` save up to the 16 most recently attached or
compared anchors. Older evidence remains attached to the thread. Project
batch staging pages candidates rather than resolved threads. The
`dispatchable` outcome is a hint from the staging transaction; claim eligibility
is checked again before submission.

A claim returns an attempt ID, generation, and lease deadline. Call
`requests.acknowledge` to record receipt. Use `renew` or `release` while the
lease is active. `finish` adds a result message and settles the active
attempt in one transaction. Expired and superseded attempts cannot finish.
`requests.assign` compares the request's `route_seq` and observed
`expected_attempt` before changing the route. It revokes that active attempt
and preserves the submitted context. Use `expired_only: true` to reject a
retry when that attempt is still live. The request keeps its mode if omitted.
Session registrations and bindings carry routing metadata, not credentials
or a remote control endpoint. `sessions.list` shows explicit bindings only.
An external host drives invocation. Native Pi delivery uses the logical
conversation ID even if the same Rex process changes conversations.

`inbox.open` reads a project's first catalog page and the authenticated viewer
in one call. Request history to include the first page of a selected thread;
`history.known_versions` can omit history the client already holds at the
same `last_change`. A fallback selection is considered only when the first
page is the whole catalog. Pass `catalog.snapshot` as `after` on refresh to
skip an unchanged read. Omit `after` to refresh after a lease deadline.
Use `inbox.conversation` to read a known project thread without refreshing
the catalog. Its optional evidence bundles attached anchors and comparisons
with the first page of immutable artifacts or revisions. Continue with
`inbox.evidence`, retaining `snapshot` and advancing `after` to its `cursor`.
None of these reads acknowledge the viewer's read position.

Thread lists return summaries. Reuse `next` as `after_id` when present.
`delivery_attempt_id` identifies the attempt shown in a summary.
`delivery_expires_in_ms` is the time remaining at the server's read, or null
when there is no live lease. Clients can recheck after that interval even if
the change feed is quiet. A deadline passing does not itself create an event.
`messages.list` reads forward with `after`. `messages.recent` starts with
newest messages and reads backward with `before`. Pass the first page's
`snapshot` with subsequent pages for the same historical view. Use the
returned `cursor` to continue a numeric page. Retrieve durable changes
with `changes` after the last processed cursor. A view refresh may overlap
with feed items. Treat records as upserts by ID. Request and attempt events
carry `request_id`. Reclaiming a lease publishes `attempt.expired` for the
previous attempt followed by `attempt.claimed` for its replacement.
Set a thread's reader position with `threads.seen` and an observed change
cursor from that thread. `threads.unread` sets a separate per-reader flag.
Acknowledging an older display cannot clear a newer flag. `requests.send`
saves the latest human revision and its attached evidence, and returns an
existing request when that revision was already sent. `requests.pending`
excludes attempts with uncertain delivery; inspect or hand those off explicitly.

`requests.send_batch` saves from an explicit list of up to 25 thread IDs or
pages a project by `after_id`. It returns per-thread saved, existing, skipped,
or failed outcomes; saving work does not confirm delivery. `requests.claim_batch`
claims up to 25 request IDs for a single project, session and mode, returning
the exact attempts to submit. A fresh ordinary batch never takes over an
active attempt even if its lease expired. Use explicit recovery for uncertain
native submissions. Retry the same key and payload to recover the receipt;
never send the notification again solely because a response was lost.

For v1 support and the migration boundary, see
[backend architecture](../../docs/backend-architecture.md#v1-compatibility-boundary).

The [public contract tests](../../tests/executor_v2.test.ts) run the pinned
Executor handler against isolated SQLite, apply the same numbered migrations,
and exercise calls with distinct linked identities. Run them with
`mise run test_executor`.
