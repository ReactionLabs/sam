# ADR 0005: Server-side action gates with named approval kinds

## Context

An agent that can act on the owner's behalf needs a choke point the
model cannot talk its way around. Client-side or prompt-level approval
("the model promises to ask first") is not a control. The gate has to
sit in the execution path, on the server side, with the owner's
decision recorded independently of the conversation that proposed the
action.

## Decision

Consequential actions are proposals in the action store
(`src/actions.ts`), decided by the owner, and executed only after an
approval exists. The kind registry is closed and named — twelve kinds
in `KINDS`: note, law, heartbeat, say, skill, draft, skill-author,
git-push, engine, spawn, delegate, pair. An unknown kind is refused by
the one source (`actionKindBlocker`), which names the valid registry
and offers the folded correction. Policy lives beside the store
(`src/approval-policy.ts`): the live box runs mode `smart` with only
`skill` auto-approved. `pair` is never auto-approved when
chat-initiated.

Two boundaries are documented in-repo and are part of this decision:

- `docs/approval-boundary.md`: the action-bound approval module is a
  storage primitive, not an authenticated approval API; a
  caller-supplied actor string must never be exposed to untrusted
  callers as if it were identity.
- `docs/mcp-security.md`: MCP tool access is read-only, opt-in, and
  deny-by-default; mutation requires authenticated, action-bound
  approval, and read-only permissions never auto-upgrade.

## Consequences

- Every widening of what SAM may do alone is a policy change in one
  place, reviewable as a diff, and (under the standing fences) the
  owner's ruling, not a code convenience.
- Proposals that wait for the owner are visible as a count (13 pending
  at the v0.4.0 audit): the gate working is supposed to look like a
  queue, not like silence.

## Status

Accepted. Issue #34 tracks the unbuilt remainder (named policy modes
Safe/Ask/Auto/Turbo, a /permissions surface, expiring grants).
