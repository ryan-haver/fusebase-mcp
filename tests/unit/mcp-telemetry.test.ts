import { INVALID_SPAN_CONTEXT, SpanKind, trace, type SpanOptions, type Tracer } from "@opentelemetry/api";
import { expect, it, vi } from "vitest";
import { GatewayRpc } from "../../src/gateway-rpc.js";
import { policyFromEnvironment } from "../../src/settings.js";
import { startServer } from "./helpers/server.js";

it("enables SDK server and gateway spans only on opt-in, without including tool arguments", async () => {
  const spans: { name: string; options?: SpanOptions; ended: boolean }[] = [];
  const tracer = trace.getTracer("offline-test");
  const startSpan: Tracer["startSpan"] = (name, options) => {
    const event = { name, options, ended: false };
    spans.push(event);
    const span = trace.wrapSpanContext(INVALID_SPAN_CONTEXT);
    span.end = () => { event.ended = true; };
    return span;
  };
  const getter = vi.spyOn(trace, "getTracer").mockReturnValue({ startSpan, startActiveSpan: tracer.startActiveSpan.bind(tracer) });
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const { id, method } = JSON.parse(String(init.body));
    const envelope = { resultType: "complete", _meta: { "io.modelcontextprotocol/serverInfo": { name: "fixture", version: "1" } } };
    return Response.json({ jsonrpc: "2.0", id, result: method === "server/discover" ? {
      ...envelope, supportedVersions: ["2026-07-28"], capabilities: { tools: {} }, ttlMs: 0, cacheScope: "private",
    } : { ...envelope, content: [], structuredContent: { ok: true } } });
  });
  try {
    for (const enabled of [false, true]) {
      vi.stubEnv("FUSEBASE_OTEL", String(enabled));
      const session = await startServer(undefined, policyFromEnvironment({ FUSEBASE_OTEL: String(enabled) }, "stdio"));
      try {
        const query = "sensitive-search-phrase";
        await session.callText("search_tools", { query });
        const rpc = new GatewayRpc("gate", "https://gateway.invalid/mcp", "sensitive-access-value", 1000, 8192);
        expect(await rpc.call("tool_call", { query })).toEqual({ ok: true });
      } finally { await session.close(); }
      if (!enabled) expect(spans).toEqual([]);
    }
    expect(spans).toContainEqual(expect.objectContaining({
      name: "tools/call search_tools", ended: true, options: expect.objectContaining({ kind: SpanKind.SERVER }),
    }));
    expect(spans).toContainEqual(expect.objectContaining({
      name: "tools/call tool_call", ended: true, options: expect.objectContaining({ kind: SpanKind.CLIENT }),
    }));
    expect(JSON.stringify(spans)).not.toContain("sensitive-");
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    getter.mockRestore();
  }
});
