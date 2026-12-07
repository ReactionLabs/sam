# ADR 0004: Bring-your-own-model — turns are provider-agnostic

## Context

SAM's owner, and later its members, hold their own model accounts.
Locking the runtime to one provider would make SAM a tenant of that
provider's pricing, availability, and model retirement schedule, and
would put the owner's key custody in SAM's hands by design rather than
by the owner's deposit.

## Decision

Turns run against a configured provider connection, never a hard-coded
one. `src/providers.ts` owns the provider registry: a provider is an id,
an endpoint, and a key environment variable name (`readProviderKey`
reads the key from the environment; the registry stores the variable's
name, never the value). Chat-completions endpoints are validated by
`assertChatCompletionsUrl`. The live install runs MiniMax-M2.5 for
every profile today; that is a configuration fact, not an architectural
one. The member door follows the same rule: a member's own key is
vaulted under their name and used for their turns.

## Consequences

- Provider outages and retirements are configuration events, not code
  events (the provider-retry and malformed-turn grading work in
  `src/provider-retry.ts` exists precisely because providers misbehave
  in provider-specific ways at the edges).
- True cross-provider failover is NOT claimed: it has never been proven
  live with a second provider key (standing gap, recorded in the audit).
- Model names are provider facts, not SAM registry entries: surfaces
  that accept a model name pass it through deliberately (ROADMAP,
  the `--model` rulings) instead of refusing names SAM does not know.

## Status

Accepted.
