# ADR 0006: Local-first sovereignty — state lives on the owner's box

## Context

SAM holds the owner's chats, memory, credentials, and operating
picture. A hosted control plane would make that data a tenant of
someone else's infrastructure and uptime. The initiative charter's
non-negotiables name this directly: local-first sovereignty,
bring-your-own-model, isolated agent identities, memory, credentials,
and permissions.

## Decision

The canonical SAM runs on hardware the owner controls (today: the
always-on box, app at `/opt/sam/app`, state at `/opt/sam/home/.sam`).
State is local files in local SQLite (ADR 0002). Credentials are
deposited into the local vault (`src/vault.ts`) and read from the box's
own environment files; secrets never enter the repo, logs, or chat.
Remote doors (the Tailscale-served dashboard, the member door, the
Telegram bridge) are transports into the local install, not copies of
it: the web app holds no data of its own (Dip's simplification ruling,
2026-11-16: no new database; accounts, chats, and memory stay in SAM's
SQLite on the box).

## Consequences

- The owner's data survives any vendor, including this project's own
  hosted surfaces going away.
- Availability is the box's availability; the heartbeat, backup timer,
  and doctor exist because a sovereign install must notice its own
  failures (see the threat model for the residual risks this accepts).
- Anything that would move state or credentials off the box is a
  consequential architectural decision and goes to the owner
  individually (initiative direction 8).

## Status

Accepted.
