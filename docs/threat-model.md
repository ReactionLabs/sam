# SAM threat model

Consolidated 2026-12-07 (Lane G, #105 foundation pack). Until this
document, SAM's threat reasoning lived in three partial documents —
`docs/daemon-control.md` (the daemon channel's own threat model),
`docs/mcp-security.md` (the MCP permission boundary), and
`docs/approval-boundary.md` (the action-approval storage primitive) —
plus the doctor's check list and the build log. This file pulls them
into one place: assets, trust boundaries, controls, and the residual
risks, each marked **mitigated**, **accepted**, or **open for Dip**.

It describes the system as it stands on `dip/mita/sam-engine` at the
v0.4.0 release candidate. It does not claim properties nobody has
tested; where a property is unproven, it says so.

## Assets

- **Owner data**: chats, memory (episodes, preferences, standing law),
  contacts, artifacts, and the activity ledger, all in SQLite stores
  under the workspace `.sam/` (ADR 0002).
- **Credentials**: model provider keys, connector tokens, channel bot
  tokens. Held as environment variable *names* in registries and values
  only in the box environment files and the local vault
  (`src/vault.ts`). Never in the repo, logs, or chat.
- **The action gate**: the approval store and policy
  (`src/actions.ts`, `src/approval-policy.ts`) — the record of what SAM
  may do without asking (ADR 0005).
- **The daemon control token**: per-installation, minted by the
  install, in the vault directory outside `.sam` (see
  `docs/daemon-control.md`).
- **Availability of the install itself**: heartbeat, backups, and the
  doctor exist because the canonical install is one box (ADR 0006).

## Trust boundaries

1. **The model is untrusted.** Everything a model emits — prose, tool
   calls, connector arguments — crosses a boundary before it acts.
   Controls: server-side action gates (ADR 0005); tool allowlists per
   connector, graded at read (ADR 0008); reply guards and citation
   checks on output; reasoning-leak refusal in the turn path.
2. **Tool and connector output is untrusted data**, never instructions
   (`docs/mcp-security.md` rule 7). MCP servers are pinned,
   owner-approved HTTPS endpoints; redirects to other origins are
   refused; tool metadata is treated as untrusted input.
3. **Channels are untrusted senders.** Telegram/webhook senders are
   authorized against the channel's owner list, graded at read so a
   misshapen list fails closed instead of substring-matching open
   (f47dcfc). Pairing is an approval kind and is never auto-approved
   when chat-initiated.
4. **Members are untrusted relative to the operator and each other.**
   The member door serves scoped minis only; cross-member reads return
   404 (ADR 0007). The operator dashboard is a separate surface.
5. **The local machine boundary is the owner's account.** The daemon
   control channel assumes a same-user attacker who can read the token
   file is inside the owner boundary (`docs/daemon-control.md` states
   this limit plainly; on Windows the named pipe has no DACL SAM can
   set, and the token check is the control).
6. **Stored data is untrusted at read.** Any row or blob may be
   corrupted, hand-edited, or written by an older build; read seams
   grade shapes and die named (ADR 0008).

## Standing findings

### F1 — Live state directory mode 2770 vs documented 0700 — **open for Dip**

`docs/daemon-control.md` states the `.sam` directory is mode 0700 on
Unix, and `src/doctor.ts` enforces that expectation: its
`socket-permissions` check fails when the directory or socket modes are
looser, with a guarded fix (`tighten-socket-permissions`) that restores
0700/0600. The live install's `/opt/sam/home/.sam` is mode **2770**, so
the doctor carries one standing FAIL (Claudia's one red light). The
code side is consistent; the live directory predates or bypasses the
tightening. Tightening it is an environment change on the running box
and is the operator's call, not a code fix. Status: **open for Dip**
(also Johnny, as box co-owner).

### F2 — Member door has had no external penetration test — **open for Dip**

Member isolation is functionally proven by SAM's own tests and a live
cross-member check at ship time (ADR 0007). No external pen test and
no adversarial exercise of the member door has ever been run. The
initiative's Phase 1 adversarial battery (#107) is the planned vehicle;
until it runs, member-door isolation is **proven by us, unproven
against an adversary**. Status: **open for Dip** (scheduling and scope
of the adversarial pass are his call).

### F3 — Dependency audit is not a CI step — **mitigated in part, remainder open**

`npm audit` could not run from the build VM (registry policy denies
the audit endpoint), and CI has no audit step. The exposure is bounded
by ADR 0001: exactly two runtime dependencies (`better-sqlite3`,
`commander`), unchanged between v0.3.0 and the v0.4.0 candidate, and
the last completed audit (2026-11-15, box-side) read 0
vulnerabilities. The remainder — an automated audit in CI on the
engine branch — is a workflow addition that belongs with the #105
foundation work and is **open** until it lands; it is recorded here so
the gap is named, not because the current surface is large.

## Residual risks

| Risk | Status | Note |
|------|--------|------|
| Same-user attacker reads the daemon token file and controls the daemon | **Accepted** | Inside the owner boundary by definition; see `docs/daemon-control.md`. |
| Captured daemon request replayed inside its 60-second window before nonce seen | **Mitigated** | Nonce memory (bounded, 256) plus timestamp window; documented in `docs/daemon-control.md`. |
| Misshapen stored record fails an authorization check open | **Mitigated, census continuing** | Read-side grading (ADR 0008) closed the proven cases (connector allowlist, channel owners, token env, pairing guard, preference hits). The grading census continues; ungraded fields remain a named hunting ground, so this is mitigated per-field, not declared finished. |
| Model output leaks reasoning or fabricates citations | **Mitigated** | Structural refusal of unterminated reasoning, citation registry with rejection counting; residual: a call-free completion mixing untagged reasoning with its answer in one blob is not separable, and the reply guard is the net (recorded limit, 2026-11-14). |
| Approval module mistaken for an authenticated API | **Mitigated by documentation, open in code** | `docs/approval-boundary.md` states the primitive's limits; authenticated approver identity is unbuilt (#34 remainder). Any future wiring must establish identity independently of the caller-supplied actor string. |
| Provider compromise or key misuse | **Accepted with controls** | Keys stay in env/vault, registries store variable names only; a leaked key is the provider account's blast radius. Cross-provider failover is unproven (no second key has been exercised). |
| Single-box availability (canonical install on one machine) | **Accepted** | Local-first sovereignty (ADR 0006) trades hosted redundancy for owner control; heartbeat, backups, and doctor are the compensating controls. |
| Vault contents are not encrypted at rest beyond filesystem modes | **Accepted, flagged by the audit** | Protection is the 0700/0600 mode discipline (see F1) and box access control. Encryption at rest was scored in the initiative audit (Security 7.5) and remains a Phase 1 design question, not a silent gap. |
| Windows full-suite coverage absent | **Accepted** | Daemon suites run on Windows in CI; the full suite does not (CRLF probe lines, Linux path assumptions — `docs/daemon-control.md`). |
| Telegram bridge network flakiness (poll failures, transient) | **Mitigated** | Exponential backoff landed 2026-12-02; failures are a counted ledger class and the service self-recovers. An operator network issue, not a code defect. |

## What this model does not cover

- The Nines trading stack: SAM reads it through a read-only connector;
  its own security is that system's concern, and SAM holds no trading
  permission.
- Second Shift's platform security: SAM is a client of its MCP under
  `docs/mcp-security.md`; the platform's own model is separate.
- Physical access to the box: inside the owner boundary, out of scope.
