# Commentry Executor app

The Commentry app stores conversations and evidence in Executor's SQLite
database. Local clients capture editor and Git data and deliver work to agents.
See [Executor and client ownership](../../docs/backend-architecture.md).

## Develop and deploy

From the repository root, run:

```sh
mise run setup_executor
mise run lint_executor
mise run test_executor
```

The tests use isolated SQLite databases. Deploy this directory with Executor app
management, using the existing app ID. A Git commit does not deploy the app.
Do not upload `node_modules`, credentials, test fixtures, or lockfiles. Do not
edit applied migrations. Keep applied migrations in the deployment bundle when
rolling back app code.

When upgrading an existing v1 deployment, migration `0009` drops the original
inbox tables. It does not migrate their history to v2. Back up or export any
original inbox data you need before deploying the cutover. Rolling back app
code does not restore dropped data.

Use `executor search --namespace commentry.v2` to discover operations and their
schemas. See the [Commentry skill](skills/commentry/SKILL.md) for request,
evidence, and review workflows.

## Identity and access

Each caller needs a Commentry workspace membership linked to their Executor
user. Create or link the `commentryIdentity` account through Executor. The
account has no credential fields. Use `v2.identities` to get its shareable
fingerprint. A workspace owner can add a member by fingerprint with
`v2.members.add`.

Use the same Executor user across clients to access the same workspaces. If you
have multiple identities in a workspace, supply the intended `identity`.
Workspace roles control writes. Readers can update their own read position.
Revocation preserves attribution on existing records.

## Recover a workspace membership

Use this procedure if a linked account record was replaced:

1. Ask the affected user to provision the replacement account and read its
   fingerprint with `v2.identities`. Verify the replacement with the user.
2. Obtain the workspace ID, actor ID, and previous fingerprint from the prior
   workspace listing or a backup of the `v2_members` table.
3. Add `membership-recovery.json` at the root of the app source:

   ```json
   {
     "workspace": "<workspace ID>",
     "actor_id": "<actor ID>",
     "previous_fingerprint": "<previous account fingerprint>",
     "replacement_fingerprint": "<replacement account fingerprint>"
   }
   ```

4. Deploy the app with the file and confirm that the deployment is active.
5. Ask the affected user to call `v2.members.recover` with the workspace and
   actor IDs. The app verifies the linked replacement and rebinds the actor.
6. Remove the grant file and deploy the normal bundle.

The actor retains its role, authored history, read positions, and conversation
write receipts. Repeating the recovery call returns its original result.

## Operational constraints

- Workspace writes use a caller-generated `key`. Retry with the same operation,
  key, and payload within the 30-day retention window to recover a receipt.
  Reusing an active key with different input fails. Empty claim receipts expire
  after 60 seconds.
- A saved request is not proof of delivery. An agent must fetch and acknowledge
  its active attempt before acting. An expired or superseded attempt cannot finish.
- Evidence is immutable. Read saved excerpts and patches before using Git
  provenance for wider context. Git cannot reconstruct unsaved text.
- Mutations, change records, and retry receipts commit together. External
  delivery is a separate local action and is not automatically replayed.
