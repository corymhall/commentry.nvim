# commentry.nvim

Commentry is a Neovim inbox for comments on code, copied text, and Git diffs.
You can discuss a thread and send work to an existing agent.

## Install

You need Neovim 0.10+, [`nui.nvim`](https://github.com/MunifTanjim/nui.nvim),
the Executor CLI, the Commentry Executor app, and the local Commentry CLI.
`diffview.nvim`, `snacks.nvim`, and Rex are optional.

Add the plugin with your plugin manager. For example, with lazy.nvim:

```lua
{
  "corymhall/commentry.nvim",
  dependencies = { "MunifTanjim/nui.nvim" },
  opts = {},
}
```

From this checkout, install the local CLI:

```sh
mise install
mise run setup_executor
mise run install-commentry
```

Deploy the [Executor app](integrations/executor/README.md),
[install the Executor CLI](https://executor.sh/docs/run/cli/from-a-shell), and
sign in to the app's host:

```sh
executor login --host https://YOUR_EXECUTOR
```

Commentry is single-owner and uses your Executor login directly.

If you use multiple Executor hosts, pin Commentry's origin independently of the
global `executor` default so `executor login` on another host does not switch
Commentry's host:

```sh
commentry host set https://YOUR_EXECUTOR
```

You can also override it per-process with `COMMENTRY_EXECUTOR_HOST`, or in
Neovim setup via `executor = { host = "https://YOUR_EXECUTOR" }` (run
`commentry host` to inspect or `commentry host unset` to clear the pinned file).

In your checkout, open the worktree inbox with `:Commentry inbox`. The first
save auto-provisions the project and worktree. Use `:Commentry inbox project`
to view all worktrees in the repository, `:Commentry inbox unassigned` for
project backlog threads, `:Commentry inbox global` or `:Commentry inbox #ideas`
for global and cross-project tag views, or `:Commentry inbox bind` to override
the local checkout destination.

## Use the inbox

Run `:Commentry comment` on a line, or select a range and run the command. Save
a draft with `Ctrl-s`. Open `:Commentry inbox` to read, edit drafts, reply, or
send threads. Inside the inbox, press `v` to switch scope, `t` to filter by
tag, `T` to edit tags, and `M` to move a thread between global, project
unassigned, and worktree scopes. Press `?` inside the inbox for all keys.

Use `:Commentry capture-text +` to comment on clipboard text, or
`:Commentry new-thread [unassigned|global] [#tag...]` to start a conversation
without a capture (`Ctrl-d` saves and sends directly and `Ctrl-p` cycles scope
from the new-thread composer). Install `diffview.nvim` and use `:Commentry open`
to comment on a diff.

For commands, keymaps, configuration, and integration details, run
`:help commentry`.

## Agent integrations

For agent delivery, install the [Commentry skill](skills/README.md).

Pi users can install the extension for native socket delivery, the `commentry`
tool, and `/threads [inbox|cards|close]`:

```sh
pi install /absolute/path/to/commentry.nvim/integrations/pi
```

Restart Pi or run `/reload`. Rex users can load
`integrations/rex/agents.lua` for agent session discovery, focus, and delivery.
See `:help commentry.agent` for Pi and Rex setup.

## Develop

Run `mise run ci` for the local checks. Run `mise run docs` to validate the
manually maintained documentation. See [CONTRIBUTING.md](CONTRIBUTING.md) for
the contribution workflow and [AGENTS.md](AGENTS.md) for project constraints.

## Troubleshoot

Run `:checkhealth commentry` and `:Commentry diagnostics`. Confirm that the
local `commentry` and `executor` executables are on PATH and that Executor is
signed in to the host containing the Commentry app.
