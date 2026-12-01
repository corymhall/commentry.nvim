# Agent skills

The `commentry` skill guides agents through `commentry.{inbox,threads,deliveries}`
operations and `COMMENTRY_BATCH` deliveries. The Executor app's skill holds the
API reference and delivery protocol, and the local skill loads that guidance.
Loading a skill does not grant tool permissions or connect an Executor account.

To install the local skill, replace the path below with your checkout path:

```sh
ln -s /absolute/path/to/commentry.nvim/skills/commentry ~/.agents/skills/commentry
```

An agent can use the skill when you ask it to read the project inbox or leave
a note in Commentry. A `COMMENTRY_BATCH` delivery can also select the skill.
The skill does not apply to ordinary code comments or plugin work.
