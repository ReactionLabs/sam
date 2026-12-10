# The SAM MCP Server and Multi-Connector Pins (#109)

SAM is an MCP client (see `docs/mcp-connectors-v1.md` and
`docs/mcp-security.md`). #109 completes the other direction:
SAM is now also an MCP **server**, and a profile may pin
**several** connectors at once.

## Multi-connector manager (client side)

The connector registry always held many named connectors;
the single point was the per-profile pin
(`agent_profiles.connector_id`). The pin is now a SET
(`src/profile-pins.ts`), stored one row per profile in the
connector store (`.sam/connectors.db`,
`profile_connector_pins`):

- Each pin names one connector, carries its **own
  allowedTools ceiling** (a narrowing of the connector's
  own approved tools, itself inside the read-only
  universe), and its **own enabled flag**.
- **Migration is read-time only.** A profile with no pin-set
  row but a legacy `connector_id` reads as a one-element
  pin set synthesized from the legacy column. Nothing is
  rewritten; writing a pin set (even an empty one) is what
  retires the legacy read for that profile.
- Every stored pin set is graded at read
  (`assertProfilePinSet`): UUID-shaped connector ids, tool
  lists inside the read-only universe, real booleans, no
  duplicate connector in one set. Shape only; a pin's values
  never enter an error.
- **Routing** (`src/connector-routing.ts`): a call names
  its connector (id or exact name) or resolves
  unambiguously from the tool name. When more than one pin
  offers the tool, the call refuses and names the
  candidates; it never guesses, because two connectors can
  front two different tenants.
- **Health**: a failing connector degrades to a named
  refusal for its tools only. In chat, a pinned connector
  whose discovery fails is simply not offered that turn
  (the system prompt names it as unavailable); the turn and
  the other connectors carry on. Only when every pinned
  connector fails does the turn refuse, naming all of them.
- Chat tool aliases stay `mcp_<tool>` for a single live
  connector and become `mcp_<connector>_<tool>` when more
  than one is live, so the model always sees which
  connector a tool reads.

Operator doors: `sam pins list <profile>`,
`sam pins set <profile> --connector <nameOrId> [--tools a,b] [--disabled]`,
`sam pins clear <profile>`.

## The SAM MCP server

`src/mcp-server.ts` serves SAM's own surface over MCP
(streamable HTTP, `POST /mcp`, protocol 2025-06-18), the
same transport shape as the client side, so another agent
(Muse, Cursor, a second SAM) can call Sam.

### Auth is the product

- **Every request** carries `Authorization: Bearer <token>`,
  initialize included, checked per request against the
  grant store before the body is parsed. There is **no
  localhost free pass**: localhost is not a security
  boundary, and a loopback caller without a token gets the
  same 401 as anyone else.
- A **grant** (`src/mcp-server-grants.ts`, stored in
  `.sam/mcp-server.db`) names one client, one scoped
  profile, and the exact server tools it may call. The
  token is printed **once** at creation; only its SHA-256
  hash is stored, and token comparison is constant-time.
- **New connections arrive read-only.** A grant created
  without an explicit tool list holds exactly
  `sam_status`, `sam_memory_recall`, `sam_scorecard`.
  Widening is a stored record change
  (`sam mcp-server grant tools`), never a flag in code.
- Stored grants are graded at read
  (`assertMcpServerGrant`): name shape, token-hash shape,
  tool names inside the server registry, boolean enabled.
- Caps mirror the client side's hostile-server battery:
  request bodies cap at 131072 bytes, tool arguments at
  16 KiB, and each grant is rate-limited to 60 requests
  per minute.

### Tools

| Tool | Kind | Behavior |
| --- | --- | --- |
| `sam_status` | read | Version, profiles, connector count, pending approvals, for the grant's profile |
| `sam_memory_recall` | read | Memory records visible to the grant's scoped profile (own scope plus shared link scopes); records are untrusted data |
| `sam_scorecard` | read | The action-gate scorecard surface |
| `sam_chat_turn` | mutating | One real chat turn as the grant's scoped profile, through the normal turn machinery (its own tools ride their own gates) |
| `sam_memory_write` | mutating | Creates a `note` proposal on the action gate; nothing is written until the owner approves |
| `sam_propose_action` | mutating | Creates a proposal on the ONE action gate; executes only on the owner's decision |

Mutating tools never execute an action. The `pair` and
`spawn` action kinds are refused outright inside
`sam_propose_action`: they never become server-callable.

### Operator doors

```sh
sam mcp-server serve [--port 4330] [--host 127.0.0.1]
sam mcp-server grant create <name> --profile <profile> [--tools a,b]
sam mcp-server grant list
sam mcp-server grant tools <name> --tools a,b
sam mcp-server grant revoke <name>
```

`serve` binds loopback by default. Binding wider never
widens access (the grant check binds on every host), but
the bind choice stays the operator's.

### Proof

`src/mcp-server.test.ts` runs the end-to-end loop over
real HTTP in a scratch workspace: unauthenticated and
wrong-token requests refused (401, initialize included);
a read-only client lists and calls exactly the read
tools; the same client attempting `sam_propose_action`
is refused named and creates nothing; a granted client
creates a proposal that sits **pending** on the action
gate; `pair`/`spawn` refused even for the granted client;
a revoked grant's token dies immediately; the raw token
appears nowhere in the grant store file. Routing and pin
proofs live in `src/connector-routing.test.ts` and
`src/profile-pins.test.ts`.
