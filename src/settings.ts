import { existsSync } from "node:fs";
import { resolveTransport, type CliFlags } from "./cli.js";
import { assertTenantHost, normalizeProfile, envFlag as flag } from "./config.js";
import { getCookieEncPath, getTokenEncPath } from "./crypto.js";
import { guidesAvailable } from "./guide-loader.js";
import { positiveInteger, resolveHttpOptions, type HttpServerOptions } from "./http-server.js";
import { effectiveTaskDelay, taskDelay } from "./mcp-tasks.js";
import { reviewPolicy } from "./mcp-input.js";
import { mcp } from "./mcp-version.js";
import { version } from "./version.js";
import type { ToolCatalog } from "./tool-catalog.js";

function names(env: NodeJS.ProcessEnv, name: string) {
  const value = env[name];
  if (value === undefined) return undefined;
  const entries = value.split(",").map(v => v.trim());
  if (!entries.every(v => /^[a-z][a-z_0-9]*$/.test(v))) {
    throw new Error(`${name} must be a comma-separated list of tool names without empty entries.`);
  }
  return entries;
}

export function policyFromEnvironment(env: NodeJS.ProcessEnv, transport = resolveTransport({}, env), starter = false) {
  const tier = (env.FUSEBASE_TOOLS ?? "core").toLowerCase();
  if (tier !== "core" && tier !== "all") throw new Error("FUSEBASE_TOOLS must be core or all.");
  const oauth = transport === "http" && Boolean(env.MCP_OAUTH_ISSUER);
  const stateless = transport === "http" && (oauth || flag(env, "MCP_STATELESS"));
  const remote = transport === "http" && !flag(env, "MCP_TRUSTED_LOCAL_CLIENT");
  if (stateless && !remote) throw new Error("MCP_STATELESS requires the default HTTP policy. Unset MCP_TRUSTED_LOCAL_CLIENT.");
  return {
    initialProfile: normalizeProfile(env.FUSEBASE_PROFILE),
    remote, stateless,
    oauth, clientCredentials: oauth && flag(env, "MCP_OAUTH_CLIENT_CREDENTIALS"),
    enterpriseManaged: oauth && flag(env, "MCP_OAUTH_ENTERPRISE_MANAGED"),
    publicCard: transport === "http" && Boolean(env.MCP_PUBLIC_URL),
    taskAfterMs: taskDelay(env.FUSEBASE_TASK_AFTER_MS, stateless),
    review: reviewPolicy(env.FUSEBASE_REVIEW),
    events: flag(env, "FUSEBASE_MCP_EVENTS"),
    openTelemetry: flag(env, "FUSEBASE_OTEL"),
    routingHeaders: transport === "http" && flag(env, "FUSEBASE_MCP_ROUTING_HEADERS"),
    starter,
    readOnly: flag(env, "FUSEBASE_READ_ONLY") || starter,
    lockProfile: flag(env, "FUSEBASE_LOCK_PROFILE"),
    allTools: tier === "all",
    allowTools: names(env, "FUSEBASE_TOOL_ALLOWLIST"),
    denyTools: names(env, "FUSEBASE_TOOL_DENYLIST"),
  };
}

/** Per-request HTTP has no session identity or persistent selection. */
export function modernHttpPolicy(policy: ReturnType<typeof policyFromEnvironment>) {
  return { ...policy, remote: true, stateless: true };
}

export function serverSettings(flags: CliFlags, env: NodeJS.ProcessEnv) {
  const transport = resolveTransport(flags, env);
  const argv = [
    ...(flags.host === undefined ? [] : ["--host", flags.host]),
    ...(flags.port === undefined ? [] : ["--port", flags.port]),
  ];
  const http = transport === "http" ? resolveHttpOptions(argv, env) : undefined;
  if (env.FUSEBASE_HOST) assertTenantHost(env.FUSEBASE_HOST);
  for (const key of ["GATE_MCP_TIMEOUT_MS", "GATE_MCP_MAX_RESPONSE_BYTES", "MCP_SHUTDOWN_TIMEOUT_MS"]) {
    const value = env[key];
    if (value !== undefined && positiveInteger(value, key) > 2_147_483_647) throw new Error(`${key} must not exceed 2147483647.`);
  }
  for (const key of ["GATE_MCP_URL", "DASHBOARDS_MCP_URL"]) {
    const value = env[key];
    if (value === undefined) continue;
    let url: URL;
    try { url = new URL(value); } catch { throw new Error(`${key} must be a valid MCP endpoint URL.`); }
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash) {
      throw new Error(`${key} must be an HTTP(S) URL without embedded credentials or a fragment.`);
    }
  }
  const maxConcurrent = env.FUSEBASE_MAX_CONCURRENT_TOOLS;
  return {
    policy: policyFromEnvironment(env, transport, flags.starter), http, transport, audit: flag(env, "FUSEBASE_AUDIT_LOG"),
    maxConcurrent: maxConcurrent === undefined ? (http ? 16 : undefined) : positiveInteger(maxConcurrent, "FUSEBASE_MAX_CONCURRENT_TOOLS"),
  };
}

function httpSummary(http?: HttpServerOptions) {
  return http && {
    stateless: Boolean(http.stateless), ...(http.publicUrl && { publicCard: true }),
    authentication: http.oauth ? "oauth" : http.authToken ? "bearer" : "loopback",
    maxSessions: http.maxSessions, sessionIdleMs: http.sessionIdleTimeoutMs, shutdownTimeoutMs: http.shutdownTimeoutMs,
  };
}

/** The doctor checks for file presence only. Decryption, browser login and remote checks belong to explicit tool calls. */
export function diagnose(settings: ReturnType<typeof serverSettings>, catalog: ToolCatalog, env: NodeJS.ProcessEnv, legacy?: ToolCatalog) {
  const profile = settings.policy.initialProfile;
  const taskAfterMs = effectiveTaskDelay(settings.http ? modernHttpPolicy(settings.policy) : settings.policy);
  const environment = !profile;
  const gate = Boolean(environment && (env.FUSEBASE_TOKEN || env.FUSEBASE_GATE_TOKEN || env.GATE_MCP_TOKEN));
  const dashboards = Boolean(environment && (env.FUSEBASE_TOKEN || env.FUSEBASE_DASHBOARDS_TOKEN || env.DASHBOARDS_MCP_TOKEN));
  const cookie = Boolean(environment && env.FUSEBASE_COOKIE);
  const tokenStore = existsSync(getTokenEncPath(profile));
  const cookieStore = existsSync(getCookieEncPath(profile));
  const external = Boolean(env.FUSEBASE_OP_ENVIRONMENT_ID);
  const errors: string[] = [];
  const hints: string[] = [];
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 19)) errors.push("Install Node.js 22.19 or newer.");
  if (!gate && !dashboards && !tokenStore && !cookie && !cookieStore && !(external && environment)) {
    errors.push(profile ? "This named profile has no stored credentials. Use fusebase-auth with the selected profile."
      : "Set FUSEBASE_GATE_TOKEN or FUSEBASE_DASHBOARDS_TOKEN, or configure a web session with fusebase-auth.");
  }
  if ((cookie || cookieStore) && !gate && !dashboards && !tokenStore && !external && (!env.FUSEBASE_HOST || !env.FUSEBASE_ORG_ID)) {
    errors.push("Set FUSEBASE_HOST and FUSEBASE_ORG_ID for a web session.");
  }
  if (external || Object.entries(env).some(([key, value]) => /^(FUSEBASE_|MCP_|GATE_MCP_|DASHBOARDS_MCP_)/.test(key) && value?.startsWith("op://"))) {
    hints.push("1Password values are resolved only when the server starts.");
  }
  if (!environment) hints.push("Named profiles use stored credentials and ignore default environment tokens and cookies.");
  if (settings.policy.review === "destructive" || settings.policy.review === "writes") {
    hints.push("Required reviews block covered operations in clients without form input. Check mcp.features.interactiveForms in check_version.");
  }
  if (settings.http && (taskAfterMs || settings.policy.review !== "off")) {
    hints.push("Route task polling and form replies to the same process. Pending operations expire after five minutes.");
  }
  if (settings.http && catalog.remote) hints.push("HTTP policy pins one profile and disables local CLI, login, file saves, Gate attachments, portal invitations, magic links, direct upstream calls and token management.");
  if (settings.policy.events) hints.push(catalog.filtered
    ? "Events are disabled by the selected tool filter."
    : "Events use client polling. Keep each cursor on one process and refresh state after a gap.");
  if (settings.http?.oauth) hints.push("OAuth is configured. Verify issuer metadata and scopes online before rollout. FuseBase credentials remain shared.");
  if (settings.http?.publicUrl) hints.push("Public Server Card discovery is enabled on /mcp/server-card and /.well-known/ai-catalog.json.");
  if (settings.http?.stateless) hints.push("Stateless HTTP serves POST /mcp only with a fixed profile and tool set. Use identical configuration on each replica.");
  if (legacy) {
    hints.push(`MCP ${mcp.modernProtocol} uses a fixed HTTP catalog. Older HTTP clients start with ${legacy.status().activeTools} tools${legacy.status().canChangeTier ? " and can change tiers" : ""}.`);
    if (!legacy.profileLocked) hints.push("Older HTTP sessions can select other profiles. Set FUSEBASE_LOCK_PROFILE=true to pin one.");
  }
  if (!settings.policy.readOnly && !catalog.filtered) hints.push("Set FUSEBASE_READ_ONLY=true for a read-only server.");
  const tools = catalog.inventory();
  const active = new Set(tools.filter(tool => tool.active).map(tool => tool.name));
  if (dashboards && !tools.some(tool => tool.connections.includes("dashboards") &&
      tool.name !== "check_session_health" && active.has(tool.name))) {
    if (catalog.filtered) hints.push("The selected tool policy excludes Dashboards tools. Check the server's allowlist and denylist.");
    else if (catalog.status().canChangeTier) hints.push('Use set_tool_tier with tier="focused" and tools=["list_dashboards","get_database_schema","get_database_rows"] for Dashboards.');
    else hints.push("The core tier has no database reads. Start with --starter for a read-only selection across both gateways.");
  }
  const guides = guidesAvailable();
  if (!guides) hints.push("Optional offline guides are absent. Install them with fusebase-guides.");
  if (!errors.length && active.has("check_session_health")) hints.push("Use check_session_health in an MCP client to verify configured routes online.");
  return {
    ok: !errors.length, offline: true, version, mcp, node: process.versions.node, transport: settings.transport,
    routingHeaders: settings.policy.routingHeaders, events: settings.policy.events && !catalog.filtered,
    taskAfterMs, review: settings.policy.review, openTelemetry: settings.policy.openTelemetry,
    http: httpSummary(settings.http), tools: catalog.status(), legacyHttpTools: legacy?.status(), maxConcurrent: settings.maxConcurrent ?? null, audit: settings.audit,
    credentials: { gate, dashboards, cookie, tokenStore, cookieStore, external, namedProfile: Boolean(profile) },
    guides, errors, hints,
  };
}

export function formatDiagnosis(report: ReturnType<typeof diagnose>) {
  return [
    `FuseBase MCP ${version} · Node ${report.node} · ${report.transport} · ${report.ok ? "configuration found" : "setup incomplete"}`,
    `MCP SDK ${report.mcp.sdk.server} · ${report.mcp.modernProtocol} with ${report.mcp.legacyProtocol} and older client support`,
    `Reviews ${report.review} · Background reads ${report.taskAfterMs ? "after " + report.taskAfterMs + " ms" : "off"} · Tracing ${report.openTelemetry ? "enabled" : "off"}`,
    `${report.tools.activeTools} active tools out of ${report.tools.totalTools} available (${report.tools.starter ? "starter" : report.tools.tier}${report.tools.readOnly ? ", read-only" : ""}).`,
    `Credentials found locally or referenced — ${Object.entries(report.credentials).filter(([key, value]) => value && key !== "namedProfile").map(([key]) => key).join(", ") || "none"}.`,
    "Offline check only. No sign-in or upstream request was made.",
    ...report.errors.map(text => "ERROR  " + text),
    ...report.hints.map(text => "  · " + text),
  ].join("\n");
}
