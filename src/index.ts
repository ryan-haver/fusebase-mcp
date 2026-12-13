#!/usr/bin/env node

import { parseCli, resolveTransport, usage } from "./cli.js";
import { version } from "./version.js";
import { publicErrorMessage } from "./error-redaction.js";

async function main() {
  const flags = parseCli(process.argv.slice(2));
  if (flags.help) return console.log(usage);
  if (flags.version) return console.log(version);
  if (flags["client-config"] !== undefined) {
    const { starterConfig } = await import("./starter.js");
    return console.log(starterConfig(flags["client-config"]));
  }

  const { createFusebaseServer } = await import("./server.js");
  const { diagnose, formatDiagnosis, modernHttpPolicy, policyFromEnvironment, serverSettings } = await import("./settings.js");
  const offlineClient = () => { throw new Error("No client available offline."); };
  if (flags["list-tools"]) {
    const transport = resolveTransport(flags, process.env);
    const policy = policyFromEnvironment(process.env, transport, flags.starter);
    const { catalog } = createFusebaseServer({ buildClient: offlineClient, ...(transport === "http" ? modernHttpPolicy(policy) : policy) });
    const tools = catalog.inventory();
    if (flags.json) console.log(JSON.stringify({ ...catalog.status(), tools }));
    else {
      console.log(`FuseBase MCP ${version} · ${catalog.status().activeTools} active · ${tools.length} available`);
      for (const tool of tools) console.log(`${tool.active ? "*" : " "} ${tool.tier.padEnd(8)} ${tool.name.padEnd(40)} ${(tool.readOnly ? "read" : tool.destructive ? "write/mixed" : "write").padEnd(12)} ${tool.connections.join(" or ")}`);
    }
    return;
  }

  const { loadDotEnvFiles, loadEnvironment } = await import("./config.js");
  if (flags.doctor) {
    if (process.env.FUSEBASE_NO_DOTENV !== "1") loadDotEnvFiles();
    const settings = serverSettings(flags, process.env);
    const { catalog } = createFusebaseServer({ buildClient: offlineClient, ...settings.policy });
    const modern = settings.http && !settings.http.stateless
      ? createFusebaseServer({ buildClient: offlineClient, ...modernHttpPolicy(settings.policy) }).catalog : undefined;
    const report = diagnose(settings, modern ?? catalog, process.env, modern ? catalog : undefined);
    console.log(flags.json ? JSON.stringify(report) : formatDiagnosis(report));
    if (!report.ok) process.exitCode = 2;
    return;
  }

  await loadEnvironment();
  const settings = serverSettings(flags, process.env);
  const { ToolRuntime, whenToolsIdle } = await import("./tool-runtime.js");
  const runtime = new ToolRuntime(settings.maxConcurrent, settings.audit ? event => console.error(JSON.stringify(event)) : undefined);
  const { clientProvider, setProxyRelayUrl } = await import("./client-factory.js");
  const buildClient = clientProvider(settings.policy.readOnly || settings.policy.remote);
  const makeSession = (legacy = Boolean(settings.http)) => createFusebaseServer({
    ...settings.policy, routingHeaders: false, buildClient, runtime, subscriptions: !settings.http?.stateless,
    ...(legacy && { taskAfterMs: 0, events: false, clientCredentials: false, enterpriseManaged: false }),
  });
  // Validate the complete policy before listening. The first client can reuse the prepared server.
  const { catalog, server } = makeSession();
  const status = catalog.status();
  console.error(`[fusebase] ${version} · ${status.activeTools} active tools · ${status.starter ? "starter" : status.tier}${status.readOnly ? " · read-only" : ""}`);

  const { loadCredentialStore } = await import("./crypto.js");
  const proxy = loadCredentialStore()?.proxy;
  let stopRelay: (() => void) | undefined;
  if (proxy) {
    const { startProxyRelay } = await import("./proxy-relay.js");
    const relay = await startProxyRelay(proxy);
    await setProxyRelayUrl(relay.url);
    stopRelay = relay.stop;
    process.once("exit", stopRelay);
  }

  const closeRelay = async () => {
    if (!stopRelay) return;
    process.off("exit", stopRelay);
    await setProxyRelayUrl(undefined);
    stopRelay();
    stopRelay = undefined;
  };

  if (settings.http) {
    const { startHttpServer } = await import("./http-server.js");
    const options = settings.http;
    let first = true;
    // HTTP 2026 has no session in which to retain a tier, local profile or workstation access.
    const buildRemote = settings.policy.remote ? buildClient : clientProvider(true);
    const makeModern = () => createFusebaseServer({ ...modernHttpPolicy(settings.policy), buildClient: buildRemote, runtime });
    const modern = makeModern();
    let prepared: typeof server | undefined = modern.server;
    const handle = await startHttpServer(options, era => {
      if (era === "modern") {
        const next = prepared ?? makeModern().server;
        prepared = undefined;
        return next;
      }
      if (!first) return makeSession().server;
      first = false;
      return server;
    }, { version, runtime });
    const base = `http://${options.host.includes(":") ? `[${options.host}]` : options.host}:${handle.port}`;
    console.error(`[fusebase] MCP server listening on ${base}/mcp (${options.oauth ? "OAuth access token required" : options.authToken ? "bearer token required" : "loopback only"})`);
    console.error(`[fusebase] MCP 2026-07-28 · ${modern.catalog.status().activeTools} fixed HTTP tools · ${options.stateless ? "Stateless POST /mcp" : "Legacy SSE /sse"} · Liveness /health · Capacity /ready · Metrics /metrics`);
    const shutdown = () => { void handle.close().then(closeRelay).then(() => process.exit(0), fatal); };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  } else {
    const { closeTasks } = await import("./mcp-tasks.js");
    const { serveStdio, StdioServerTransport } = await import("@modelcontextprotocol/server/stdio");
    const { taskTransport } = await import("./task-subscriptions.js");
    // A discovery probe can be discarded if the host falls back to initialize.
    // Keep the task transport tied to the modern instance and drain the selected server.
    let active = server;
    const connection = serveStdio(({ era }) => {
      active = era === "legacy" ? makeSession(true).server : server;
      return active;
    }, {
      // Allow the advertised 32 MiB decoded upload plus its base64 expansion and envelope.
      transport: taskTransport(new StdioServerTransport(process.stdin, process.stdout, { maxBufferSize: 48 * 1024 * 1024 }), server),
      onerror: error => console.error("[fusebase] MCP stdio:", publicErrorMessage(error)),
    });
    let closing = false;
    const shutdown = () => {
      if (closing) return;
      closing = true;
      closeTasks(active);
      const deadline = setTimeout(() => process.exit(1), Number(process.env.MCP_SHUTDOWN_TIMEOUT_MS ?? 10_000));
      deadline.unref();
      void whenToolsIdle(active).then(async () => {
        await new Promise<void>(resolve => setImmediate(resolve));
        await connection.close();
        await closeRelay();
        clearTimeout(deadline);
      }).catch(fatal);
    };
    process.stdin.once("end", shutdown);
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    console.error("[fusebase] MCP server running on stdio");
  }
}

function fatal(error: unknown): never {
  const message = publicErrorMessage(error);
  if (process.argv.includes("--json") && (process.argv.includes("--doctor") || process.argv.includes("--list-tools"))) {
    console.log(JSON.stringify({ ok: false, errors: [message] }));
  } else console.error("[fusebase] " + message);
  process.exit(1);
}

main().catch(fatal);
