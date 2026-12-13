import type { FusebaseClient } from "./client.js";
import { loadEncryptedCookie } from "./crypto.js";
import { publicErrorMessage } from "./error-redaction.js";
import { gatewayIdentity } from "./gate-bridge.js";
import { jsonResult } from "./tools/helpers.js";

type Check<T> = { state: "connected"; value: T } | { state: "disabled" } | { state: "failed"; error: string };

async function probe<T>(configured: boolean, call: () => Promise<T>): Promise<Check<T>> {
  if (!configured) return { state: "disabled" };
  try { return { state: "connected", value: await call() }; }
  catch (error) { return { state: "failed", error: publicErrorMessage(error) }; }
}

export async function sessionHealth(client: FusebaseClient, profile?: string) {
  const bridge = client.gateBridge;
  const hasCookie = Boolean(client.getCookie());
  const hasToken = Boolean(bridge?.isConfigured);
  if (!hasCookie && !hasToken) {
    return {
      ...jsonResult({
        status: "MISSING", profile: profile || "default", authenticated: false,
        recommendation: "Configure a Gate or Dashboards token, or sign in with fusebase-auth. Run fusebase-mcp --doctor for setup checks.",
      }),
      isError: true,
    };
  }

  // The cookie probe uses a client without a bearer header, auto-refresh or Gate fallback.
  const [gate, dashboards, web] = await Promise.all([
    probe(Boolean(bridge?.hasGate), async () => {
      const reply = await bridge!.whoami("gate");
      const grants = reply.auth?.permissions;
      return {
        ...gatewayIdentity(reply),
        markdownV3: grants ? {
          read: grants.includes("notes.markdown.read"),
          write: grants.includes("notes.markdown.write"),
        } : undefined,
      };
    }),
    probe(Boolean(bridge?.hasDashboards), async () => gatewayIdentity(await bridge!.whoami("dashboards"))),
    probe(hasCookie, async () => (await client.listWebWorkspaces()).length),
  ]);
  const identity = gate.state === "connected" ? gate.value : undefined;
  const dash = dashboards.state === "connected" ? dashboards.value : undefined;
  const ids = [identity?.orgId, dash?.orgId, client.organizationId].filter(Boolean);
  const mismatch = new Set(ids).size > 1;
  const checks = { gate, dashboards, web };
  const failed = Object.entries(checks).flatMap(([name, result]) =>
    result.state === "failed" ? [{ name, error: result.error }] : []);
  const authenticated = Object.values(checks).some(route => route.state === "connected");
  const expired = failed.length > 0 && failed.every(({ error }) =>
    /\b401\b|unauthorized|invalid (?:access )?token|(?:token|session) expired/i.test(error));
  const stored = hasCookie && (profile || !process.env.FUSEBASE_COOKIE) ? loadEncryptedCookie(profile) : null;
  const saved = Date.parse(stored?.savedAt || "");
  const ageHours = Number.isFinite(saved) ? Math.max(0, Math.round((Date.now() - saved) / 3600000)) : null;
  const status = !authenticated ? expired ? "EXPIRED" : "UNREACHABLE"
    : mismatch || failed.length || (ageHours ?? 0) > 100 ? "WARNING" : "HEALTHY";
  const recommendation = mismatch ? "The configured connections refer to different organizations. Check the selected profile and tenant settings."
    : status === "EXPIRED" ? "The configured connections rejected authentication. Check your tokens or sign in again with fusebase-auth."
    : failed.length ? `Check ${failed.map(route => route.name).join(", ")} connectivity, permissions and configuration. See the route errors.`
    : status === "WARNING" ? "The stored web session is over 100 hours old. Consider signing in again soon."
    : "All configured connections responded.";
  return jsonResult({
    status, profile: profile || "default", authenticated, recommendation, ageHours,
    authMode: hasToken ? hasCookie ? "HYBRID" : "DIRECT_TOKEN" : "SESSION_COOKIE",
    routes: Object.fromEntries(Object.entries(checks).map(([name, result]) => [name,
      result.state === "failed" ? result : {
        state: result.state,
        protocolVersion: result.state === "connected" && (name === "gate" || name === "dashboards")
          ? bridge?.protocolVersion?.(name) : undefined,
      }])),
    gateConfigured: Boolean(bridge?.hasGate),
    gateConnected: gate.state === "connected",
    gateError: gate.state === "failed" ? gate.error : undefined,
    gateOrgId: identity?.orgId,
    gateDomain: identity?.orgDomain,
    permissionsCount: identity?.permissions.length,
    markdownV3Permissions: identity?.markdownV3,
    dashboardsConfigured: Boolean(bridge?.hasDashboards),
    dashboardsConnected: dashboards.state === "connected",
    dashboardsOrgId: dash?.orgId,
    tenantMismatch: mismatch,
    host: client.host || identity?.orgDomain || dash?.orgDomain,
    cookiesStored: stored?.meta?.cookieCount ?? 0,
    workspaceCount: web.state === "connected" ? web.value : null,
    error: failed.map(({ name, error }) => `${name}: ${error}`).join(" | ") || undefined,
  });
}
