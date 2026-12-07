import { connectors, readConnectorTool, type Connector } from "./connectors.js";
import { pinEffectiveTools, type ProfileConnectorPin } from "./profile-pins.js";

// Tool routing across a profile's pin set (#109).
//
// A call either NAMES its connector (by id or exact name) or
// resolves unambiguously from the tool name alone: exactly
// one enabled pin whose effective tools include the tool.
// Ambiguity refuses NAMED - it lists the candidate connectors
// and asks the caller to name one - and never guesses,
// because two connectors can front two different tenants
// and a guessed route reads the wrong business's data.
//
// Health: callRoutedConnectorTool never throws for a
// connector-side failure. A connector that is down, refuses,
// or answers garbage degrades to a named refusal FOR ITS
// TOOLS ONLY ({ ok:false, connector, error }); the turn and
// every other connector carry on. Resolution failures (no
// pin offers the tool, an ambiguous tool, a named connector
// that is not pinned) are refusals of the same shape, so a
// caller can surface them all the same way.
export interface ResolvedRoute {
  pin: ProfileConnectorPin;
  connector: Connector;
  effectiveTools: string[];
}

export type RoutedCallResult =
  | { ok: true; connector: string; tool: string; result: unknown }
  | { ok: false; connector: string | null; tool: string; error: string };

function usableRoutes(root: string, pins: ProfileConnectorPin[]): ResolvedRoute[] {
  const known = connectors(root);
  const routes: ResolvedRoute[] = [];
  for (const pin of pins) {
    if (!pin.enabled) continue;
    const connector = known.find((c) => c.id === pin.connectorId);
    if (!connector || !connector.enabled) continue;
    routes.push({ pin, connector, effectiveTools: pinEffectiveTools(pin, connector) });
  }
  return routes;
}

function pinNames(routes: ResolvedRoute[]): string {
  return routes.length ? routes.map((r) => r.connector.name).join(", ") : "none";
}

/** Resolve one tool call against the pin set. Throws a named
 *  refusal (never a guess) when the call cannot be routed. */
export function resolveConnectorForTool(
  root: string,
  pins: ProfileConnectorPin[],
  opts: { tool: string; connectorRef?: string | null },
): ResolvedRoute {
  const routes = usableRoutes(root, pins);
  if (opts.connectorRef) {
    const route = routes.find((r) => r.connector.id === opts.connectorRef || r.connector.name === opts.connectorRef);
    if (!route) {
      throw new Error("Connector \"" + opts.connectorRef + "\" is not an enabled pin for this profile. Pinned connectors: " + pinNames(routes));
    }
    if (!route.effectiveTools.includes(opts.tool)) {
      throw new Error("Tool \"" + opts.tool + "\" is not approved on connector \"" + route.connector.name + "\" for this profile. Approved tools on that connector: " + (route.effectiveTools.length ? route.effectiveTools.join(", ") : "none"));
    }
    return route;
  }
  const offering = routes.filter((r) => r.effectiveTools.includes(opts.tool));
  if (!offering.length) {
    throw new Error("No pinned connector offers tool \"" + opts.tool + "\" for this profile. Pinned connectors: " + pinNames(routes));
  }
  if (offering.length > 1) {
    throw new Error("Tool \"" + opts.tool + "\" is offered by more than one pinned connector (" + offering.map((r) => r.connector.name).join(", ") + "); name the connector to route it. Refusing to guess.");
  }
  return offering[0]!;
}

/** Call a tool through the pin set. Resolution and connector
 *  health failures come back as named refusals; only a
 *  success carries a result. */
export async function callRoutedConnectorTool(
  root: string,
  pins: ProfileConnectorPin[],
  tool: string,
  args: Record<string, unknown> = {},
  connectorRef?: string | null,
): Promise<RoutedCallResult> {
  let route: ResolvedRoute;
  try {
    route = resolveConnectorForTool(root, pins, { tool, connectorRef });
  } catch (error) {
    return { ok: false, connector: null, tool, error: error instanceof Error ? error.message : String(error) };
  }
  try {
    const result = await readConnectorTool(route.connector, tool, args, root);
    return { ok: true, connector: route.connector.name, tool, result };
  } catch (error) {
    return {
      ok: false,
      connector: route.connector.name,
      tool,
      error: "Connector \"" + route.connector.name + "\" unavailable for tool \"" + tool + "\": " + (error instanceof Error ? error.message : String(error)),
    };
  }
}
