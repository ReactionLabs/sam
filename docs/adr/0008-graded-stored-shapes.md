# ADR 0008: Stored records are graded at read; misshapen shapes die named

## Context

SQLite rows and JSON blobs do not enforce their own shapes. A store
that casts a stored row straight to its record type lets a corrupted
or hand-edited value flow into authorization decisions. The build
program proved this repeatedly with live-shaped examples: a connector
`allowedTools` stored as a bare string turned `includes()` into
substring matching and failed the tool allowlist open (a6e498b); a
channel owner list stored as a string did the same to the Telegram
owner check (f47dcfc); a channel `tokenEnv` stored as another
variable's name resolved that variable's secret as the channel
credential (d66e901); a text `hits` value satisfied a numeric `>= 3`
comparison in SQLite and promoted a single note straight to standing
law (74e79d5).

## Decision

Every store's read seams grade the records they return against the
writers' own shapes, through a named assertion per field family (for
example `assertChannelProfile`, `assertChannelOwners`,
`assertChannelTokenEnv`, `assertChannelName` in `src/channels.ts`;
`assertConnectorAllowedTools` in the connector store). A record that
fails its grade dies at the first read with a plain named error that
describes the shape only and never echoes the value. Stores stay
permissive for internal writers by design; the grade is a read-side
law. Where a diagnostic surface must degrade around a bad record
instead of dying (the heartbeat channel-name gate), it reads through a
named exempt seam with every other grade applied, and a test pins both
behaviors on the same corrupt store.

## Consequences

- Corruption fails closed and fails loud, at the read, with the field
  named — instead of failing open inside an authorization check or
  dying as a raw TypeError three consumers away.
- The refusal/grading series is a standing census, not a one-time
  sweep: each newly graded store inventories its remaining ungraded
  fields in the same pass (the ROADMAP records the series run by run).
- Refusals and grade errors never leak protected content (draft
  bodies, memory content, credential values): shape only, never the
  value.

## Status

Accepted. The census continues under the hourly build loop; no run
declares it complete.
