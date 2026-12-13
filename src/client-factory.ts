/**
 * Builds FusebaseClient instances for a given agent profile.
 *
 * Gate bridges are cached per token set, so each profile uses the tokens stored for it
 * (COR-13) and bridges with the same tokens share one MCP session.
 */

import { createHash } from "node:crypto";
import { ProxyAgent } from "undici";
import { FusebaseClient, type ClientProvider } from "./client.js";
import { FusebaseGateBridge, GatewayIdentityError, type GateIdentity } from "./gate-bridge.js";
import type { Gateway } from "./gateway-rpc.js";
import { checkCancelled } from "./request-context.js";
import { loadEncryptedCookie } from "./crypto.js";
import { assertTenantHost, normalizeProfile, resolveTokens, hasAnyToken, type TokenConfig } from "./config.js";

const bridges = new Map<string, FusebaseGateBridge>();
const MAX_BRIDGES = 64;
let proxyDispatcher: ProxyAgent | undefined;

/** Clients are short lived. Keep one connection pool for the process-owned relay. */
export async function setProxyRelayUrl(url: string | undefined): Promise<void> {
  const previous = proxyDispatcher;
  proxyDispatcher = url ? new ProxyAgent(url) : undefined;
  if (previous) await previous.destroy();
}

/** The Gate bridge for a token set, created once and reused. */
export function bridgeFor(tokens: TokenConfig): FusebaseGateBridge | undefined {
  if (!hasAnyToken(tokens)) return undefined;
  const key = createHash("sha256").update(JSON.stringify([
    tokens.gateToken, tokens.dashboardsToken, tokens.token,
    process.env.GATE_MCP_URL, process.env.DASHBOARDS_MCP_URL,
    process.env.GATE_MCP_TIMEOUT_MS, process.env.GATE_MCP_MAX_RESPONSE_BYTES, process.env.FUSEBASE_OTEL,
  ])).digest("hex");
  let bridge = bridges.get(key);
  if (!bridge) {
    // Selection is already complete. The bridge must not fill absent named-profile
    // credentials from the default environment (including the other gateway's token).
    bridge = new FusebaseGateBridge({ gateToken: tokens.gateToken, dashboardsToken: tokens.dashboardsToken, token: tokens.token, useEnvironment: false });
    if (bridges.size >= MAX_BRIDGES) {
      const oldest = bridges.keys().next();
      if (!oldest.done) bridges.delete(oldest.value);
    }
  } else {
    bridges.delete(key);
  }
  bridges.set(key, bridge);
  return bridge;
}

function credentials(profile?: string) {
  profile = normalizeProfile(profile);
  const tokens = resolveTokens(profile);
  const gateBridge = bridgeFor(tokens);
  const environmentCookie = profile ? "" : process.env.FUSEBASE_COOKIE || "";
  const stored = environmentCookie ? null : loadEncryptedCookie(profile);
  const cookie = environmentCookie || stored?.cookie || "";
  const host = process.env.FUSEBASE_HOST || tokens.host || stored?.meta?.host;
  const orgId = process.env.FUSEBASE_ORG_ID || tokens.orgId;
  if (profile && !cookie && !gateBridge) {
    throw new Error(`Profile '${profile}' has no usable credentials. Authenticate this profile explicitly. Default credentials are not inherited.`);
  }
  return { profile, tokens, gateBridge, cookie, host, orgId, stored };
}

function configuredClient(
  state: ReturnType<typeof credentials>,
  options: { identities?: GateIdentity[]; probe?: boolean; readOnly?: boolean } = {},
): FusebaseClient {
  const { profile, tokens, gateBridge, cookie, stored } = state;
  const identities = options.identities ?? [];
  const orgId = state.orgId || identities.find(i => i.orgId)?.orgId;
  const host = state.host || identities.find(i => i.orgDomain)?.orgDomain;
  if (!options.probe && (!orgId || (!host && (cookie || !gateBridge)))) {
    throw new Error("FuseBase is not configured. Set FUSEBASE_HOST and FUSEBASE_ORG_ID for a web session, or supply a valid Gate or Dashboards token for discovery.");
  }
  if (host) assertTenantHost(host);
  const sameHost = (a: string, b: string) => a.toLowerCase().replace(/\.$/, "") === b.toLowerCase().replace(/\.$/, "");
  if ((host && stored?.meta?.host && !sameHost(stored.meta.host, host)) ||
    (host && tokens.host && !sameHost(tokens.host, host)) || (tokens.orgId && tokens.orgId !== orgId) ||
    identities.some(identity => identity.orgId && identity.orgId !== orgId)) {
    throw new Error("Credentials do not match the configured tenant. Use credentials for the same FuseBase organization.");
  }

  return new FusebaseClient({
    host: host ?? "",
    orgId: orgId ?? "",
    cookie: cookie || undefined,
    token: options.probe ? undefined : tokens.token,
    gateToken: options.probe ? undefined : tokens.gateToken,
    dashboardsToken: options.probe ? undefined : tokens.dashboardsToken,
    gateBridge,
    autoRefresh: Boolean(cookie && !options.probe && !options.readOnly),
    profile,
    proxyDispatcher,
  });
}

/** Synchronous API for consumers that already know their tenant. */
export function buildClient(profile?: string): FusebaseClient {
  return configuredClient(credentials(profile));
}

/** A local tools/list or search_tools call never depends on the network. Resolve identity
 * only for the requested profile, without changing process-wide tenant defaults. */
export function clientProvider(readOnly = false): ClientProvider {
  return async (profile, options) => {
    const state = credentials(profile);
    const { gateBridge, host, orgId, cookie } = state;
    const probe = Boolean(options?.probe);
    const identities: GateIdentity[] = [];
    // Verify the token even when the operator has already configured a tenant.
    // Health checks query each route independently and may need a domain for the cookie probe.
    if (gateBridge && (!probe || (cookie && (!host || !orgId)))) {
      const targets = (["gate", "dashboards"] as const).filter(t => t === "gate" ? gateBridge.hasGate : gateBridge.hasDashboards);
      const required = options?.requireGateway === "default" ? targets[0] : options?.requireGateway;
      const attempts = await Promise.allSettled(targets.map(target => gateBridge.getIdentity(target)));
      checkCancelled();
      const verified = new Set<Gateway>();
      for (const [i, result] of attempts.entries()) {
        if (result.status === "fulfilled") {
          identities.push(result.value);
          verified.add(targets[i]);
        } else if (!probe && result.reason instanceof GatewayIdentityError) {
          throw result.reason;
        } else if (!probe && targets[i] === required) {
          const label = required === "gate" ? "Gate" : "Dashboards";
          throw new Error(`Could not verify the configured ${label} identity. Run check_session_health to check access and connectivity. The requested operation was not sent.`, { cause: result.reason });
        }
      }
      if (!probe && verified.size < targets.length) {
        // Never pass failed credentials to either gateway or to the tenant web API.
        if (!verified.size && !(cookie && host && orgId) && attempts[0]?.status === "rejected") throw attempts[0].reason;
        const { tokens } = state;
        state.tokens = {
          host: tokens.host, orgId: tokens.orgId,
          gateToken: verified.has("gate") ? tokens.gateToken || tokens.token : undefined,
          dashboardsToken: verified.has("dashboards") ? tokens.dashboardsToken || tokens.token : undefined,
        };
        state.gateBridge = verified.size ? gateBridge.forTargets(verified) : undefined;
      }
    }
    return configuredClient(state, { identities, probe, readOnly });
  };
}
