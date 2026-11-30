# Write a review

## Choose topics

Publish one thread per independently reviewable topic. A topic can describe a
bug, intentional change, refactor, question, or observation. A reviewer should
be able to answer one topic without answering another. Keep a change and its
supporting tests together. Do not create one topic per file or invent bugs.
Respect an explicit request for one summary.

A shared overview can link topics and record baselines, exclusions, and checks.
For stacked branches, exclude differences inherited from the parent branch.

## Explain and support each topic

Use a title that names the behavior or consequence. Explain what changed and
its practical effect. For a bug, state the trigger and consequence first. For
an unresolved bug, recommend a fix or follow-up and say whether it should
block the change. For a fixed bug, identify the change and evidence to inspect.

Choose one clear example. Prefer observed output or a real diff. Label
hypothetical examples as illustrative. Compare versions of the same material
and name the baselines. If evidence is unavailable, say so.

Use immutable anchors for navigable evidence and comparisons for two versions
of the same material. Tests support implementation evidence but do not replace
it. Link related topics by title and thread ID. Keep logs and full reports out
of individual messages.

If a fix exposes a separate concern, describe the fix in the original thread.
Create a linked topic if the remaining concern needs an independent decision.

## Publish and verify

Discover `v2.threads.publish`. Use a durable `key` for the publication and a
unique `item_key` per topic. Include the first message and evidence anchors.
Retry a lost response with the same payload and key.

Save separate comparisons with `v2.comparisons.create` after publication.
Those writes are not part of the publication transaction. Match every topic key
to its receipt and verify separate evidence writes before reporting completion.
Report any topic or evidence that could not be saved. Do not read full threads
solely to repeat a successful receipt check.
