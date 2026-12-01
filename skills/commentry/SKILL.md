---
name: commentry
description: Load the Executor reference for the Commentry API (commentry.inbox, commentry.threads, commentry.deliveries) and COMMENTRY_BATCH deliveries.
---

# Commentry

Before using the inbox or handling a `COMMENTRY_BATCH` notice, load the
`commentry` skill from the configured Executor connection with
`skills({app: "commentry", name: "commentry"})`. Discover the server's skills
tool and read its entry guidance if needed.

If you use the configured Executor CLI, run:

```sh
executor skills --app commentry --name commentry
```

Follow the Executor skill to call `commentry.inbox.*`, `commentry.threads.*`,
and `commentry.deliveries.*` and to load its references. Pass the skill's
version and revision when reading a reference. If the skill is unavailable,
report the failure. Do not guess a write path or use another inbox.

In Antigravity CLI (`agy`), run `commentry agent link-agy` (or
`commentry agent link-agy --select` to attach it immediately) once per `agy`
launch when asked to enable native Commentry delivery for the current session.
