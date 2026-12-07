# Architecture Decision Records

The standing architecture decisions SAM is built on, written down
2026-12-07 as part of the #105 foundation pack. Until this directory
existed these decisions lived only in code shape, commit messages, and
the ROADMAP; the initiative audit (Phase 1) flagged that as a gap:
a decision nobody can read is a decision the next builder re-litigates.

Each record is context, decision, consequences, status. Decisions are
grounded in the code as it stands on `dip/mita/sam-engine`; where a
decision's origin is a ruling recorded in `~/workspace/sam-review/ROADMAP.md`
or the repo docs, the record says so. Nothing here invents history:
where the origin is simply "the code has always been shaped this way,"
the record says that instead.

| # | Decision | Status |
|---|----------|--------|
| [0001](0001-typescript-node-single-package.md) | TypeScript/Node single-package core, two runtime dependencies | Accepted |
| [0002](0002-sqlite-only-store-open-database.md) | SQLite is the only store; every store routes through `openDatabase` | Accepted |
| [0003](0003-cli-first.md) | CLI-first: every feature drivable from the CLI and the API | Accepted |
| [0004](0004-bring-your-own-model.md) | Bring-your-own-model: turns are provider-agnostic | Accepted |
| [0005](0005-server-side-action-gates.md) | Server-side action gates with named approval kinds | Accepted |
| [0006](0006-local-first-sovereignty.md) | Local-first sovereignty: state lives on the owner's box | Accepted |
| [0007](0007-dashboard-member-door-split.md) | Dashboard and member door are separate surfaces with separate trust | Accepted |
| [0008](0008-graded-stored-shapes.md) | Stored records are graded at read; misshapen shapes die named | Accepted |
| [0009](0009-ci-covers-the-engine-branch.md) | CI runs on the engine branch, not only on main | Accepted |
