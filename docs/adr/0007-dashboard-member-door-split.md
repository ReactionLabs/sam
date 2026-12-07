# ADR 0007: Dashboard and member door are separate surfaces with separate trust

## Context

SAM has two human-facing web surfaces with different trust levels. The
owner dashboard is the operator's console for the canonical install.
The member door serves other people's scoped SAMs (per-person
profiles, `src/minis.ts`) to members who must never see the operator's
install, each other's data, or the box's credentials.

## Decision

The surfaces are separate programs with separate workspaces:

- The owner dashboard (`src/dashboard.ts` and its companions) serves
  the canonical install's workspace, reached through the stable
  Tailscale door, per-boot token in the dashboard log.
- The member door (branch `dip/mita/sam-webapp`, live as
  `sam-member-door.service`, workspace `/opt/sam/member-home`) serves
  per-account scoped minis. A mini's turns load only its own chats, its
  own standing law, and the one connector pinned to its profile
  (`src/minis.ts` header states the scoping law). Member sign-in is
  email magic link only; the app keeps no store of its own (ADR 0006).
- Pairing/door state for minis has its own store
  (`.sam/mini-doors.db` via `src/mini-door.ts`), not the owner
  dashboard's session state.

Isolation between members was proven live at ship time (member A and
member B cross-reads return 404). The honest limit is recorded in the
threat model as F2: isolation is functionally proven by our own tests;
no external penetration test has been run.

## Consequences

- A bug or compromise in the member door does not by itself reach the
  operator's workspace, and the dashboard's broader powers are never
  exposed on the member surface.
- Two surfaces to maintain; shared behavior must flow through the
  engine and the CLI/API (ADR 0003), not through copying dashboard code
  into the door.

## Status

Accepted.
