import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, it, vi } from "vitest";
import { startHttpServer } from "../../src/http-server.js";
import { createFusebaseServer } from "../../src/server.js";
import { modernHttpPolicy, policyFromEnvironment } from "../../src/settings.js";
import { requestSignal, waitForRequest } from "../../src/request-context.js";
import { ToolRuntime } from "../../src/tool-runtime.js";
import { fakeClient } from "./helpers/server.js";
import { modernHttp } from "./helpers/modern-http.js";

const options = { host: "127.0.0.1", port: 0, allowedHosts: ["127.0.0.1"], allowedOrigins: [], maxSessions: 5 };
const page = { name: "get_page_content", arguments: { pageId: "page", workspaceId: "ws", contentVersion: "markdown_v3" } };

it("mirrors only public content versions when routing is enabled, verifying headers before tool execution", async () => {
  const read = vi.fn(async () => ({ markdown: "Private", revision: 7 }));
  const buildClient = vi.fn(() => fakeClient({ markdownNote: read }));
  const policy = modernHttpPolicy(policyFromEnvironment({ FUSEBASE_MCP_ROUTING_HEADERS: "true" }, "http"));
  const handle = await startHttpServer(options, () => createFusebaseServer({ ...policy, buildClient }).server, { version: "test" });
  const base = `http://127.0.0.1:${handle.port}`;
  const post = modernHttp(base);
  const mcp = new Client({ name: "routing", version: "1" }, { versionNegotiation: { mode: "auto" } });
  const seen: string[][] = [];
  try {
    expect((await post("tools/call", page)).error?.code).toBe(-32020);
    expect((await post("tools/call", page, { "Mcp-Param-Content-Version": "v2" })).error?.code).toBe(-32020);
    expect(buildClient).not.toHaveBeenCalled();
    await mcp.connect(new StreamableHTTPClientTransport(new URL(base + "/mcp"), {
      fetch: (url, init) => {
        const headers = new Headers(init?.headers);
        for (const [key, value] of headers) if (key.startsWith("mcp-param-")) seen.push([key, value]);
        return fetch(url, init);
      },
    }));
    const { tools } = await mcp.listTools();
    const mirrored = tools.filter(t => JSON.stringify(t.inputSchema).includes("x-mcp-header")).map(t => t.name).sort();
    expect(mirrored).toEqual(["append_page_content", "create_page", "get_page_content", "update_page_content"]);
    expect((await mcp.callTool(page)).structuredContent).toMatchObject({ revision: 7 });
    expect(seen).toEqual([["mcp-param-content-version", "markdown_v3"]]);
    expect(read).toHaveBeenCalledExactlyOnceWith("ws", { action: "read", pageId: "page" });
  } finally { await mcp.close(); await handle.close(); }
});

it("honors the requesting HTTP stream's progress token and cancels work when it closes", async () => {
  let signal: AbortSignal | undefined;
  const readPageDocument = vi.fn(async () => {
    signal = requestSignal();
    await waitForRequest(5000);
    return { text: "done", format: "markdown" };
  });
  const runtime = new ToolRuntime(1);
  const handle = await startHttpServer({ ...options, maxSessions: 1, stateless: true }, () => createFusebaseServer({
    buildClient: () => fakeClient({ readPageDocument }), runtime, stateless: true,
  }).server, { version: "test", runtime });
  const base = `http://127.0.0.1:${handle.port}`;
  const client = new Client({ name: "progress", version: "1" }, { versionNegotiation: { mode: "auto" } });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(base + "/mcp")));
    const controller = new AbortController();
    const progress: string[] = [];
    const request = client.callTool({ name: "get_page_content", arguments: { workspaceId: "ws", pageId: "p" } }, {
      signal: controller.signal, onprogress: event => { progress.push(event.message ?? ""); },
    });
    const failed = expect(request).rejects.toThrow();
    await vi.waitFor(() => expect(progress).toContain("Starting FuseBase operation"));
    expect(runtime.atCapacity()).toBe(true);
    const post = modernHttp(base);
    const filter = { notifications: { resourceSubscriptions: ["fusebase://workspaces/ws/pages/p/markdown"] } };
    const subscription = await post.raw("subscriptions/listen", filter);
    try {
      expect(subscription.status).toBe(200);
      expect((await post.raw("subscriptions/listen", filter)).status).toBe(503);
      expect((await post.raw("tools/list", {})).status).toBe(503);
    } finally { await subscription.body?.cancel(); controller.abort(); }
    await failed;
    await vi.waitFor(() => expect(runtime.snapshot()).toMatchObject({ active: 0, cancelled: 1 }));
    expect(signal?.aborted).toBe(true);
    expect((await fetch(base + "/ready")).status).toBe(200);
  } finally { await client.close(); await handle.close(); }
});
