# ADR 0009: CI runs on the engine branch, not only on main

## Context

`.github/workflows/ci.yml` has existed since early in the project, but
its push trigger named only `main`. All development happens on
`dip/mita/sam-engine` (588 commits ahead of main at the v0.4.0 audit,
main untouched since v0.3.0 on 2026-11-14), so in practice CI ran only
when a pull request to main was opened — the engine branch, where
every commit lands, had no CI at all. The suite was kept green by the
hourly loop's local runs and the release pristine-verification ritual,
not by CI. The initiative audit (Phase 1) flagged this as a foundation
gap. Nothing in the history suggests the exclusion was deliberate; the
workflow predates the engine-branch working method and was never
updated when the work moved.

## Decision

The workflow triggers on pushes to `main` and to
`dip/mita/sam-engine`, and on pull requests (which covers PRs to
main). The full-suite job runs `npm ci`, `npm run build`, `npm test`
on Node 22 and 24. The daemon-control job (Ubuntu + Windows, daemon
suites only) is unchanged; the full suite is still not run on Windows
for the reasons recorded in `docs/daemon-control.md` (checkout CRLF
rewrites the reserved `src/engine.ts` probe lines; some path tests
assume a Linux host). With `package-lock.json` now tracked (d8a2242),
installs use `npm ci` for reproducibility.

## Consequences

- Every engine commit gets an independent CI verdict instead of only
  the loop's local one; a red run caused by the suite's known
  load-sensitive timing flakes is reported as exactly that, with
  standalone proof — the workflow is never weakened to hide a flake.
- CI time is spent on the branch that changes hourly; that is the
  point.

## Status

Accepted, 2026-12-07 (Lane G, #105 foundation pack).
