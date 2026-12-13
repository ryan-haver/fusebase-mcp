/**
 * In-process MCP server + client wired the same way as createFusebaseServer() in
 * src/index.ts, but with a fake FusebaseClient so no network is touched.
 */
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { taskTransport } from "../../../src/task-subscriptions.js";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createFusebaseServer, type ServerDeps } from "../../../src/server.js";
import type { FusebaseClient } from "../../../src/client.js";

/**
 * A FusebaseClient stand-in: listed methods are used as given, anything else rejects
 * so an unexpected network path shows up as a clear test failure.
 */
export function fakeClient(overrides: Record<string, unknown> = {}): FusebaseClient {
  const base: Record<string, unknown> = { host: "unit-test.invalid", orgId: "unit-org", organizationId: "unit-org", gateBridge: undefined, getCookie: () => "unit-cookie", ...overrides };
  return new Proxy(base, {
    get(target, prop: string) {
      if (prop in target) return target[prop];
      if (prop === "then") return undefined;
      return () => Promise.reject(new Error(`fakeClient: ${prop}() not stubbed`));
    },
  }) as unknown as FusebaseClient;
}

export const testProtocol = process.env.FUSEBASE_TEST_PROTOCOL === "legacy" ? "2025-11-25" : "2026-07-28";

export async function startServer(client: FusebaseClient = fakeClient(), { listen = true, ...opts }: { tier?: "core" | "all"; listen?: boolean } & Partial<ServerDeps> = {}) {
  const { server, catalog } = createFusebaseServer({ buildClient: () => client, allTools: opts.tier === "all", ...opts });

  const mcp = new Client({ name: "unit", version: "0" }, {
    versionNegotiation: { mode: testProtocol === "2026-07-28" ? "auto" : "legacy" },
  });
  const listChanged: number[] = [];
  mcp.setNotificationHandler("notifications/tools/list_changed", async () => {
    listChanged.push(Date.now());
  });

  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const connection = serveStdio(() => server, { transport: taskTransport(serverSide, server) });
  await mcp.connect(clientSide);
  if (mcp.getNegotiatedProtocolVersion() !== testProtocol) throw new Error("Unexpected test protocol negotiation.");
  if (listen && mcp.getProtocolEra() === "modern" && mcp.getServerCapabilities()?.tools?.listChanged) {
    await mcp.listen({ toolsListChanged: true });
  }

  // Real clients discover schemas before executing tools. The SDK validates all structured payloads after this.
  await mcp.listTools();

  return {
    mcp,
    catalog,
    listChanged,
    async callText(name: string, args: Record<string, unknown> = {}) {
      const res = await mcp.callTool({ name, arguments: args });
      const first = Array.isArray(res.content) ? res.content[0] : undefined;
      return { isError: Boolean(res.isError), text: first?.type === "text" ? first.text : "" };
    },
    async close() {
      await mcp.close();
      await connection.close();
    },
  };
}
