// Capture the official OTLP/HTTP exporters' JSON on loopback. No running collector is required.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { GatewayRpc } from "../../dist/gateway-rpc.js";
import { policyFromEnvironment } from "../../dist/settings.js";
import { startServer } from "../unit/helpers/server.ts";

const fixture = createRequire(join(process.argv[2], "package.json"));
const { TracerProvider, SimpleSpanProcessor } = fixture("@opentelemetry/sdk-trace");
const { MeterProvider, PeriodicExportingMetricReader } = fixture("@opentelemetry/sdk-metrics");
const { OTLPTraceExporter } = fixture("@opentelemetry/exporter-trace-otlp-http");
const { OTLPMetricExporter } = fixture("@opentelemetry/exporter-metrics-otlp-http");
const { metrics, trace } = fixture("@opentelemetry/api");
const traces = [], readings = [];
const marker = "synthetic-private-value";

function gateway({ id, method }) {
  const envelope = {
    resultType: "complete", _meta: { "io.modelcontextprotocol/serverInfo": { name: "loopback", version: "1" } },
  };
  const result = method === "server/discover" ? {
    ...envelope, supportedVersions: ["2026-07-28"], capabilities: { tools: {} }, ttlMs: 0, cacheScope: "private",
  } : { ...envelope, content: [], structuredContent: { ok: true } };
  return { jsonrpc: "2.0", id, result };
}

const server = createServer(async (request, response) => {
  if (request.method !== "POST") return response.writeHead(405).end();
  try {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    let reply = {};
    if (request.url === "/mcp") reply = gateway(body);
    else if (request.url === "/v1/traces") traces.push(body);
    else if (request.url === "/v1/metrics") readings.push(body);
    else return response.writeHead(404).end();
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify(reply));
  } catch { response.writeHead(400).end(); }
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const base = "http://127.0.0.1:" + server.address().port;
const tracer = new TracerProvider({ spanProcessors: [
  new SimpleSpanProcessor({ exporter: new OTLPTraceExporter({ url: base + "/v1/traces", timeoutMillis: 4000 }) }),
] });
const meter = new MeterProvider({ readers: [
  new PeriodicExportingMetricReader({
    exporter: new OTLPMetricExporter({ url: base + "/v1/metrics", timeoutMillis: 4000 }), exportIntervalMillis: 60_000,
  }),
] });

try {
  assert(trace.setGlobalTracerProvider(tracer));
  assert(metrics.setGlobalMeterProvider(meter));
  for (const enabled of [false, true]) {
    process.env.FUSEBASE_OTEL = String(enabled);
    const session = await startServer(undefined, policyFromEnvironment(process.env, "stdio"));
    try {
      const query = marker + "-query";
      assert.equal((await session.callText("search_tools", { query })).isError, false);
      const rpc = new GatewayRpc("gate", base + "/mcp", marker + "-bearer", 5000, 8192);
      assert.deepEqual(await rpc.call("tool_call", { query }), { ok: true });
    } finally { await session.close(); }
    await tracer.forceFlush();
    await meter.forceFlush();
    if (!enabled) {
      assert.equal(traces.length, 0);
      assert.equal(readings.length, 0);
    }
  }
  const spans = traces.flatMap(t => t.resourceSpans).flatMap(r => r.scopeSpans).flatMap(s => s.spans);
  const durations = readings.flatMap(t => t.resourceMetrics).flatMap(r => r.scopeMetrics).flatMap(s => s.metrics);
  for (const [kind, name] of [[2, "tools/call search_tools"], [3, "tools/call tool_call"]]) {
    assert(spans.some(span => span.name === name && span.kind === kind), "Expected " + name);
  }
  for (const side of ["server", "client"]) {
    const name = "mcp." + side + ".operation.duration";
    const metric = durations.find(m => m.name === name);
    assert(metric?.unit === "s" && metric.histogram.dataPoints.some(p => Number(p.count) > 0), "Expected " + name);
  }
  assert(!JSON.stringify([traces, readings]).includes(marker), "Unexpected tool or authorization value in telemetry");
  console.log("OpenTelemetry passed. Opt-out, server and client spans, duration histograms and argument privacy.");
} finally {
  try { await Promise.all([meter.shutdown(), tracer.shutdown()]); }
  finally {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
  }
}
