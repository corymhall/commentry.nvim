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

To capture one scenario, select `popup`, `card`, or `range`:

```sh
./scripts/ui-capture-rpc --scenario popup --preset laptop-small
```

## Inspect the output

A single capture writes `tmp/ui-capture-rpc-gallery/index.html`. A multi-preset
capture writes `tmp/ui-capture-rpc-presets/index.html`. The comparison pages are:

- `tmp/ui-capture-rpc-presets/compare/popup.html`
- `tmp/ui-capture-rpc-presets/compare/card.html`
- `tmp/ui-capture-rpc-presets/compare/range.html`

## Renderer support

The renderer supports normal windows, splits, floating windows, inline extmarks,
line highlights, cursor placement, and color or text changes reported through
multigrid redraw events.

Extend the renderer if validation needs popup completion, the command line,
external messages, mouse behavior, or border and blend details that it does not
render.

## Related files

- `.codex/skills/neovim-ui-capture/SKILL.md`
- `lua/commentry/dev/ui_bridge.lua`
- `scripts/ui-capture-rpc.lua`
- `scripts/ui-capture-rpc`
