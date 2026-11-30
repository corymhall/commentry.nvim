# Contributing

## Make a change

1. Create a branch for the change.
2. Update the code, tests, and documentation as needed.
3. Run the local checks:
   - `mise run format`
   - `mise run lint`
   - `mise run test`
   - `mise run health`
   - `mise run docs`
4. Open a pull request using `.github/pull_request_template.md`.

## AI-assisted contributions

Follow `AGENTS.md` when an agent works on this repository. Keep changes within
the requested scope. Report each validation command and its result. Escalate
changes that require an incompatible behavior or API change.

## Documentation

Maintain `README.md` and `doc/commentry.txt` by hand. Update both when
user-facing behavior changes. `mise run docs` validates help tags and public
command coverage.
