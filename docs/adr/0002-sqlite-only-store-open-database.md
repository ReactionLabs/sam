# ADR 0002: SQLite is the only store; every store routes through `openDatabase`

## Context

SAM keeps many kinds of state: chats, actions, channels, connectors,
memory, loops, doors, and more. Early shapes risked each store picking
its own persistence (JSON files, ad-hoc SQLite, in-memory maps), which
makes backup, restore, and shape discipline somebody's future problem.
Dip's simplification ruling (2026-11-16, recorded in the lane notes):
"no dumb database we don't need" — one store, no extra database
systems.

## Decision

All persistent state lives in SQLite databases under the workspace's
`.sam/` directory, and every store opens its database through the one
door: `openDatabase` in `src/sqlite.ts`. As of this record, 62 of the
152 non-test source modules route through it, and the generated
scorecard (Lane E) inventories the store-door modules mechanically so
a store that bypasses the door shows up in the count.

## Consequences

- Backup and restore are file operations on known paths (P9 backups
  run box-side against these files).
- One place owns pragmas, migrations, and connection behavior; a store
  cannot quietly invent its own.
- JSON blobs inside rows are still possible, which is why ADR 0008
  (graded stored shapes) exists: the door controls the database, the
  grades control what rides inside it.
- No network database, no external service dependency: consistent with
  ADR 0006 (local-first sovereignty).

## Status

Accepted. Store convergence was a named landing in the v0.2.0 release
notes ("store convergence" listed in the release metadata commit
f945bc5).
