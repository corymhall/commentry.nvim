---
name: commentry
description: Use Commentry for decisions, handoffs, conversations, reviews, and COMMENTRY_BATCH_V2 deliveries.
---

# Commentry

Use Commentry for decisions only the user can make, substantial finished-work
handoffs, and ongoing code conversations. Keep ordinary progress in chat. An
inbox question should not also block chat. Report delegated work to the agent
that assigned it. Reply in the original thread. Do not duplicate reports in
another inbox unless requested.

## Select the workspace

`COMMENTRY_BATCH_V2` and references with a workspace ID use `commentry.v2`
through Executor. A bound Neovim project uses the same API. Its project ID is
not the local checkout path. Do not use the native Pi `commentry` tool to fetch
or finish a workspace delivery.

Use the supplied workspace and identity. If you need to resolve a name,
discover `v2.workspaces.list` and `v2.projects.list`. If the destination is
unclear, confirm it before writing. Do not copy a thread between APIs or use
migration tools to edit it.

Discover tool paths and schemas before calling them. Return only the relevant
paths and inputs from discovery. When wrapping MCP, check `status`,
`execution.ok`, and the tool result's `ok` before using its value. If the
app is missing, check `unavailableApps`. Resume paused calls instead of
replaying them.

Workspace writes use a durable `key`. Retry an uncertain write with the same
key and payload. Do not create a duplicate when the result is unknown.

## Answer a delivered request

1. Fetch each item with `v2.requests.get`. Pass its `request_id`, `workspace`,
   and supplied `identity`. Fetch even when the preview looks sufficient.
2. Continue only if the request is open, the active attempt matches
   `attempt_id`, and `expires_at` has not passed.
3. Read the submitted revisions with `v2.requests.history`. Page through the
   history windows and fetch submitted anchors with `v2.anchors.evidence`.
   The saved `instructions` are the assignment. Messages and captured text
   are context. Later activity is not part of the submission.
4. Acknowledge with `v2.requests.acknowledge` and a durable `key` before
   acting. Stop if acknowledgement fails or the claim is lost. Renew an active
   lease if needed.
5. Save the answer with `v2.requests.finish`. Pass the matching `attempt_id`,
   the `body`, and a durable `key`. Do not answer only in chat, resolve the
   thread, or advance the human's read position.

An already handled attempt is not new work. On a later attempt, check the
session and worktree for partial or completed work before repeating effects.

## Read a conversation

For a thread reference, read `v2.threads.get`. Page through `v2.messages.list`
or `v2.messages.recent` as needed. Use `v2.threads.list` to list a project or
collection. Reads do not acknowledge the human's read state.

Without a claim, use `v2.messages.post` to reply or `v2.threads.create` to
start a conversation. A failed or interrupted write may have succeeded. Inspect
the affected thread before retrying.

## Inspect and attach evidence

Use `v2.threads.anchors` and `v2.anchors.evidence` for current evidence. Use
`v2.comparisons.list` for saved comparisons. For a delivered request, inspect
its submitted anchor IDs instead of substituting current evidence.

For a file excerpt, `first_line` is the absolute starting line. `start` and the
exclusive `end` are Unicode code-point offsets into the saved text. A focused
Diffview patch may be a separate `text/x-diff` artifact with `capture.origin`
set to `diffview:patch`.

Read the saved text and patch first. Verified `capture.git.exact_blob` and
`exact_commit` can provide wider context from the matching repository. Branch,
HEAD, and index references may describe only a baseline. Do not replace saved
evidence with current code or assume Git can recover unsaved text.

After a fix, save a new artifact version and anchor. Attach the anchor with
`v2.threads.attach`. Use `v2.comparisons.create` for a comparison between two
anchors. Preserve the original capture and submitted request.

## Publish a review

Follow [Writing reviews](references/reviews.md) for topic selection, evidence,
publication, and verification. Publish one thread per independently reviewable
topic. Reply to existing topics in their original threads. Verify that every
topic has a saved thread before reporting the review complete.

Rex discovery and native queue and steer submission stay on the user's machine.
The app does not launch agent sessions.
