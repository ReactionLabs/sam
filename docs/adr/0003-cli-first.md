# ADR 0003: CLI-first — every feature drivable from the CLI and the API

## Context

SAM is operated by agents as much as by people. A capability that only
exists behind a dashboard button cannot be scripted, tested headlessly,
or driven by another agent, and its proof degenerates to screenshots.
Dip's standing API-first / CLI-first rule for the fleet (2026-10-05 /
2026-10-08, in the workspace AGENTS.md): if it can't be driven from
the terminal and the API, it's not done.

## Decision

The TypeScript CLI (`src/cli.ts`, shipped as the `sam` bin) is the
surface of record: 86 top-level commands, roughly 300 with
subcommands (Lane C inventory, 2026-12-06). New capabilities land as
CLI verbs and store/API behavior first; dashboard and web surfaces are
views over the same operations, never the only door. The ROADMAP
records this as a recurring landing criterion ("CLI parity" /
"CLI-first parity" entries throughout the build log).

## Consequences

- The hourly build loop can exercise every new surface by hand (CLI or
  API) before deploying, which is step 4 of its standing orders.
- The Rust TUI and the web app consume the same operations instead of
  re-implementing them (see ADR 0001 and ADR 0007).
- CLI output discipline matters: piped output stays byte-stable plain
  text (the Groovy CLI landing, 786ccda, confines color and banners to
  TTYs), because scripts and agents parse it.

## Status

Accepted.
