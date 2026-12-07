# ADR 0001: TypeScript/Node single-package core, two runtime dependencies

## Context

SAM is one agent runtime that must run identically on the owner's box,
a member's install, and in CI. Every additional runtime dependency is
supply-chain surface, install weight, and a version that can drift.
The cold-install measurement (Program B, 100 seconds clone to first
answered chat) is only possible because the install is small.

## Decision

The core is a single TypeScript package on Node (>= 22), compiled with
`tsc` (`package.json`: `"build": "tsc -p tsconfig.json"`), with exactly
two runtime dependencies: `better-sqlite3` and `commander`
(`package.json` `dependencies`). New runtime dependencies are not added
casually; devDependencies (types, test tooling) do not ship.

A Rust terminal face (`cli-rust/`, the `sam-cli` TUI) exists beside the
core as a remote client of the dashboard API. Lane C's evaluation
(2026-12-06) settled its role: it is a lightweight remote face and a
living contract test for the dashboard API, never a second engine and
never built to command parity.

## Consequences

- Install is `npm ci` plus a native build of `better-sqlite3`; the
  cold-install walk stays measurable in seconds.
- The audit surface for supply chain is two packages (see the threat
  model, F3: the dependency audit is not yet a CI step).
- Anything the runtime needs that is not in these two packages is
  written in-repo (for example the provider retry, grading, and MCP
  client code under `src/`).

## Status

Accepted. In force since the project's start; package shape unchanged
through v0.3.0 and the v0.4.0 release candidate (Lane A verified the
dependency set byte-identical between main and the engine tip).
