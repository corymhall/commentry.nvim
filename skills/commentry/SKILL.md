---
name: commentry
description: Load the canonical Executor skill for Commentry decisions, handoffs, conversations, and reviews. Also use for COMMENTRY_BATCH_V2, COMMENTRY_BATCH_V1, COMMENTRY_THREAD_V1, or COMMENTRY DELIVERY.
---

# Commentry

The `commentry` skill shipped by the Commentry Executor app is authoritative.
Before inbox work, load it from the configured Executor connection with
`skills({app: "commentry", name: "commentry"})`. Discover that server's skills
tool and read its entry guidance if needed. If using the already configured
Executor CLI instead, run `executor skills --app commentry --name commentry`.

Follow the app skill to choose the inbox API and load any references it calls
for. When reading a reference, use the version and revision from the skill
result. If the app skill is unavailable, report that rather than guessing a
write path or opening a different inbox.
