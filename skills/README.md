# Agent skills

The `commentry` skill guides agents through inbox requests, conversations, and
reviews. The Executor app's skill contains the protocol and recovery rules.
The local skill loads that guidance. Loading a skill does not grant tool
permissions or connect an Executor account.

To install the local skill, replace the path below with your checkout path:

```sh
ln -s /absolute/path/to/commentry.nvim/skills/commentry ~/.agents/skills/commentry
```

An agent can use the skill when you ask it to read the project inbox or leave
a note in Commentry. A delivered request can also select the skill. The skill
does not apply to ordinary code comments or plugin work.

To evaluate review behavior, see [Run an agent review trial](../docs/agent-review-trials.md).
