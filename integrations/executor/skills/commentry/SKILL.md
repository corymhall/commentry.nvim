---
name: commentry
description: Reference for the Commentry v2 API, including conversations, evidence, batch publication, and COMMENTRY_BATCH_V2 deliveries.
---

# Commentry v2 API

## Connect and scope calls

Use Executor to discover tools and schemas under `commentry.v2`. Discover
related tools together. Use default page sizes unless a tool documents a
larger limit. A `COMMENTRY_BATCH_V2` notice supplies the workspace, optional
identity, and request and attempt IDs. Use those values as supplied. For
other calls, `v2.workspaces.list` and `v2.projects.list` resolve names to IDs.
A project ID is not a local path. The native Pi `commentry` tool is a
checkout-scoped adapter; use Executor directly for request and attempt tools.

Check the outer result's `status`, `execution.ok`, and each tool result's
`ok` before reading its value. If discovery does not return the app, check
`unavailableApps`. Resume paused calls; do not replay them.

Workspace writes take a durable `key`. For a retry after an unknown result,
reuse the same key and payload. Changing either can cause a conflict or a
second write.

## Conversations

| Operation | Tool |
| --- | --- |
| List threads for a project or collection | `v2.threads.list` |
| Read a thread and its snapshot | `v2.threads.get` |
| Read messages | `v2.messages.list` or `v2.messages.recent` |
| Create a thread, optionally with an opening message | `v2.threads.create` |
| Post a message, optionally with an exact reply target | `v2.messages.post` |
| Atomically create a thread with captured evidence | `v2.threads.capture` |
| Publish several threads in one transaction | [Batch publication](references/reviews.md) |

For thread lists, pass the returned `next` as `after_id`. For message pages,
reuse `snapshot` and pass `cursor` as `after` for `v2.messages.list` or
`before` for `v2.messages.recent`. Reading and posting do not acknowledge the
human's read state. Read acknowledgement and resolution are separate operations.

For ordinary agent-authored writes through Executor, pass `agent_runtime` at
the top level on creation, capture, posting, or batch publication. Use a
lowercase harness slug such as `pi` or `codex`, or `agent` if unknown. The
native Pi tool supplies this field. This is a display label and does not
change the authenticated workspace member.

## Delivered request protocol

For each item in a `COMMENTRY_BATCH_V2` notice:

1. Call `v2.requests.get` with `workspace`, `identity` if supplied, and
   `request_id`. Proceed only if the request is open and the active attempt
   matches the supplied `attempt_id` and has not passed `expires_at`.
2. Read `instructions` from the request. For each returned history window,
   page its submitted revisions with `v2.requests.history`. If the request
   has submitted anchor IDs, fetch them with `v2.anchors.evidence`. These
   references are pinned; the current conversation may contain later revisions.
3. Call `v2.requests.acknowledge` with the matching `attempt_id` and a durable
   key. Stop if acknowledgement fails or the claim is lost. Use
   `v2.requests.renew` to extend an active lease.
4. To complete the request, call `v2.requests.finish` with the matching
   `attempt_id`, the answer `body`, and a durable key. This saves the answer
   in the request's thread and settles the attempt atomically. The answer's
   harness label comes from the attempt's session. Completion does not resolve
   the thread or advance its read position.

Repeated notices can refer to the same attempt. A later attempt generation
can refer to work already started; check for prior effects before retrying.

## Evidence

Use `v2.threads.anchors` and `v2.anchors.evidence` to retrieve attached
evidence. Use the request's submitted anchor IDs for a pinned request.
`v2.comparisons.list` returns saved comparisons.

For a file excerpt, `first_line` is the absolute starting line. `start` and
the exclusive `end` are Unicode code-point offsets into the saved text. A
focused Diffview patch may be a separate `text/x-diff` artifact with
`capture.origin` set to `diffview:patch`. Verified `capture.git.exact_blob`
and `exact_commit` can identify wider context in the matching repository.
Branch, HEAD, and index references may describe only a baseline and cannot
reconstruct unsaved text.

To attach a new capture to an existing thread, call `v2.artifacts.save` to save
an artifact version, `v2.anchors.create` to reference that version, and
`v2.threads.attach` with the anchor ID. To compare two anchors, use
`v2.comparisons.create`. Attaching new evidence does not replace an existing
capture or change a submitted request.

Session discovery and native queue or steer submission are local host
operations. The Executor app does not launch agent sessions.
