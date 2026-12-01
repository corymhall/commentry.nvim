# Capture the Neovim UI

Use the capture scripts to check Commentry UI changes against Neovim redraw
state. The scripts start an embedded Neovim instance and render screenshots
from multigrid redraw events.

## Capture screenshots

Run a preset or compare both presets:

```sh
./scripts/ui-capture-rpc --preset laptop-small
./scripts/ui-capture-rpc --preset desktop-wide
./scripts/ui-capture-rpc --all-presets
```

Use `laptop-small` as the stricter baseline. The presets use these grid sizes:

- `laptop-small`: `220x18`
- `desktop-wide`: `320x54`

To capture one scenario, select `popup`, `diffview`, or `inbox`:

```sh
./scripts/ui-capture-rpc --scenario popup --preset laptop-small
```

## Inspect the output

A single capture writes `tmp/ui-capture-rpc/index.html`. A multi-preset capture
writes `tmp/ui-capture-rpc/index.html` (or `<out-dir>/index.html` when
`--out-dir` is passed) with side-by-side compare pages:

- `<out-dir>/compare/popup.html`
- `<out-dir>/compare/diffview.html`
- `<out-dir>/compare/inbox.html`

## Renderer support

The renderer supports normal windows, splits, floating windows, inline extmarks,
line highlights, cursor placement, and color or text changes reported through
multigrid redraw events.

Extend the renderer if validation needs popup completion, the command line,
external messages, mouse behavior, or border and blend details that it does not
render.

## Related files

- `.codex/skills/neovim-ui-capture/SKILL.md`
- `scripts/ui_bridge.lua`
- `scripts/ui-capture-rpc.lua`
- `scripts/ui-capture-rpc`
