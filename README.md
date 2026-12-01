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

Use the same hostname for tool and app-management commands. `executor apps
login` authorizes app management only; Pi and Neovim still need the tool login
above.

In your checkout, open the worktree inbox with `:Commentry inbox`. The first
save creates the project and registers the checkout if needed. Use
`:Commentry inbox project` to see all worktrees in the repository, or
`:Commentry inbox bind` to choose a different destination.

## Use the inbox

Run `:Commentry comment` on a line, or select a range and run the command. Save
with `Ctrl-s`. Open `:Commentry inbox` to read or send the comment. Press `?`
inside the inbox for its keys.

Use `:Commentry capture-text +` to comment on clipboard text, or
`:Commentry new-thread` to start a conversation without a capture. Install
`diffview.nvim` and use `:Commentry open` to comment on a diff.

For commands, keymaps, configuration, and integration details, run
`:help commentry`. For agent delivery, install the
[Commentry skill](skills/README.md). Pi users can also install the extension:

```sh
pi install /absolute/path/to/commentry.nvim/integrations/pi
```

Restart Pi or use `/reload`. See `:help commentry.agent` for Pi and Rex setup.

## Develop

Run `mise run ci` for the local checks. Run `mise run docs` to validate the
manually maintained documentation. See [CONTRIBUTING.md](CONTRIBUTING.md) for
the contribution workflow and [AGENTS.md](AGENTS.md) for project constraints.

## Troubleshoot

Run `:checkhealth commentry` and `:Commentry diagnostics`. Confirm that the
local `commentry` and `executor` executables are on PATH and that Executor is
signed in to the host containing the Commentry app.
