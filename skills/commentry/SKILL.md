---
name: commentry
description: Load the Executor skill for Commentry decisions, handoffs, conversations, reviews, and COMMENTRY_BATCH_V2 deliveries.
---

# Commentry

Before using the inbox, load the `commentry` skill from the configured Executor
connection with `skills({app: "commentry", name: "commentry"})`. Discover the
server's skills tool and read its entry guidance if needed.

If you use the configured Executor CLI, run:

```sh
executor skills --app commentry --name commentry
```

Follow the Executor skill to select the inbox API and load its references. Pass
the skill's version and revision when you read a reference. If the skill is
unavailable, report the failure. Do not guess a write path or use another inbox.
