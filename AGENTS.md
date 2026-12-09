# Contributor instructions

Commentry targets Neovim 0.10+. It uses Lua, Go, and TypeScript. Run commands
from the repository root. Use `mise run ci` for the full local gate and
`mise run docs` to validate the manually maintained documentation.

## Invariants

- Keep `:Commentry` as the single user-facing command entrypoint.
- Keep setup idempotent and validate configuration in `lua/commentry/config.lua`.
- Keep all conversations in the inbox backend. Preserve captured text and Git
  provenance, including for Diffview scratch buffers.
- Keep original captures and sent messages immutable (only `draft` threads may
  be edited or discarded before sending). Separate read state, resolution, and
  delivery progress. Commit each mutation, its change records, and its retry
  receipt in one transaction.
- Follow [Executor and client ownership](docs/backend-architecture.md).
- Keep the Executor backend small and single-owner: 10 tables and 17 unversioned
  tools under `commentry.{inbox,threads,deliveries}`. Do not add tables, tools,
  or multi-tenant/lease layers without an active caller in the same change.
- Keep `commentry executor-client` as the single Executor transport across the
  repo. Do not add new `executor call` subprocess wrappers. Keep `commentry
  host`, `commentry scope`, and `commentry agent` pure-local with state in
  `$XDG_STATE_HOME/commentry/`.
- Keep modules cohesive and readable: split files when they mix unrelated
  responsibilities, and never compress code with comma expressions, cryptic
  abbreviations, or omitted schemas just to shrink line count.
- Keep `scripts/ui_bridge.lua` outside runtime `lua/`.
- Keep tests deterministic and offline-safe. Do not add network-dependent tests.
- Never fall back to terminal paste after a native Pi submission error.
- Keep Commentry's bundled skills and startup guidance procedural. Users choose
  when to use an inbox and what to publish. The local skill loads the Executor
  API reference.
- Keep documentation aligned with behavior. `mise run docs` validates manually
  maintained docs; it does not generate them.
- Do not change public API or configuration compatibility without updating tests
  and docs. Ask for direction before making a breaking change.
- Do not edit unrelated files. Stop if concurrent edits create a merge risk.

## Changes and checks

- Run `mise run format` and `mise run lint` for broad Lua or formatting changes.
- Run `mise run test` for plugin behavior changes.
- Run `mise run docs` for documentation or docs validation changes.
- Run `mise run health` for plugin wiring or health changes.
- For Go changes, use Go 1.26.5 and golangci-lint v2 through mise. Read
  `.agents/skills/cobra-viper/SKILL.md` for command work. Inspect the check plan
  with `mise exec -- hk run check --safe --plan --json` before editing Go.
  Scope agent checks to changed files with `--files0-from`; retain diagnostics.
  Run `mise run format_go`, `mise run lint_go`, and `mise run build`.
- Run `mise run setup_executor` before checks on a fresh checkout, including
  `build` and `install-commentry`.
- For Neovim UI changes, follow `.codex/skills/neovim-ui-capture/SKILL.md`.
  Use `./scripts/ui-capture-rpc --all-presets` and judge `laptop-small` as the
  stricter baseline.
- Report exact validation commands and results. Ask for direction if tests,
  implementation, and docs disagree, new dependencies are needed, or CI
  constraints require an undocumented tradeoff.

## Install, deploy, and verify

Install, deploy, and verify affected components in their actual runtime. A
local build or passing checks alone do not complete behavior changes.

- For CLI changes, run `mise run install-commentry`. Verify that the executable
  on PATH is the new build and is the executable Neovim uses.
- For Executor changes, deploy the app and migrations to the configured app.
  Verify the active deployment and affected API behavior.
- For Neovim or Pi changes, install or reload as needed and verify the runtime.
- If activation needs approval, authorization, or user interaction, request it
  and report the work as incomplete until activation and verification succeed.
  Do not substitute a different target.
- Documentation-only work does not require unrelated installation or deployment.
  Honor requests to leave changes undeployed or uninstalled and report them.

Keep pull requests scoped and reversible. Include risks, rollback notes, and
validation results for behavior changes.
