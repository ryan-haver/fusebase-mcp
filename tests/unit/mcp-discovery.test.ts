import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import { describe, expect, it, vi } from "vitest";
import { startHttpServer } from "../../src/http-server.js";
import { createFusebaseServer } from "../../src/server.js";
import { fakeClient, startServer, testProtocol } from "./helpers/server.js";

const modern = testProtocol === "2026-07-28";
const status = "fusebase://status";
const page = "fusebase://workspaces/ws/pages/p/markdown";
const append = { workspaceId: "ws", pageId: "p", markdown: "private change" };

describe("revision-aware discovery", () => {
  it("advertises private freshness per operation, with uncached workspace data", async () => {
    const session = await startServer();
    try {
      const { mcp } = session;
      const discovery = { ttlMs: 60_000, cacheScope: "private" };
      const fresh = { ttlMs: 0, cacheScope: "private" };
      const tools = await mcp.listTools();
      expect(tools.tools.every(t => t.title?.trim())).toBe(true);
      const lists = [await mcp.listPrompts(), await mcp.listResources(), await mcp.listResourceTemplates()];
      const live = await mcp.readResource({ uri: status });
      const result = await mcp.callTool({ name: "check_version", arguments: {} });
      const content = live.contents[0];
      if (!("text" in content)) throw new Error("Expected status JSON");
      const info = JSON.parse(content.text).mcp;
      expect(result.structuredContent).toMatchObject({ mcp: info });
      expect(info).toMatchObject({
        protocolVersion: testProtocol,
        sdk: { apps: expect.stringMatching(/^2\./), tasks: expect.stringMatching(/^\d+\./) },
        features: {
          cacheHints: modern, interactiveForms: false, review: "auto", explorer: true, resultViews: true, clientSupportsExplorer: false,
          taskAfterMs: 2000, backgroundReads: false, routingHeaders: false, resourceUpdates: true, sessionCompletions: true,
          dynamicTools: true, openTelemetry: false, skills: ["fusebase-find", "fusebase-pages", "fusebase-tables", "fusebase-edit"],
        },
      });
      if (modern) {
        expect(mcp.getDiscoverResult()).toMatchObject(discovery);
        for (const list of lists) expect(list).toMatchObject(discovery);
        expect(tools).toMatchObject(fresh);
        expect(live).toMatchObject(fresh);
      } else {
        for (const result of [tools, live, ...lists]) expect(result).not.toHaveProperty("ttlMs");
      }
    } finally { await session.close(); }
  });

  it("returns the same schemas through exact discovery and the full, stable catalog", async () => {
    const session = await startServer(undefined, { tier: "all" });
    try {
      const { tools } = await session.mcp.listTools();
      expect(tools).toHaveLength(200);
      expect((await session.mcp.listTools()).tools).toEqual(tools);
      for (const tool of tools) {
        const detail = session.catalog.search({ name: tool.name, offset: 0, limit: 1 }).results[0];
        expect(detail.inputSchema, tool.name).toEqual(tool.inputSchema);
        expect(detail.outputSchema, tool.name).toEqual(tool.outputSchema);
      }
    } finally { await session.close(); }
  });

  it("delivers verified skill manifests using the SDK and plain resources", async () => {
    const session = await startServer();
    try {
      const skills = new SkillsClient(session.mcp);
      expect(skills.supported).toBe(true);
      const { skills: entries } = await skills.list();
      expect(entries.map(e => e.frontmatter.name).sort()).toEqual(["fusebase-edit", "fusebase-find", "fusebase-pages", "fusebase-tables"]);
      for (const entry of entries) {
        const manifest = await skills.read(entry);
        expect(manifest.text).toContain("name: " + entry.frontmatter.name);
        const read = await session.mcp.readResource({ uri: entry.uri });
        expect(read.contents[0]).toMatchObject({ text: manifest.text, mimeType: "text/markdown" });
        if (modern) expect(read).toMatchObject({ ttlMs: 300_000, cacheScope: "private" });
      }
    } finally { await session.close(); }
  });

  it("serves the explorer as a bundled MCP App with no remote dependencies", async () => {
    const session = await startServer();
    try {
      const { mcp } = session;
      const explorer = (await mcp.listTools()).tools.find(t => t.name === "search_tools");
      const uri = "ui://fusebase/tool-explorer.html";
      expect(explorer?._meta).toMatchObject({ ui: { resourceUri: uri }, "ui/resourceUri": uri });
      const viewUri = "ui://fusebase/results.html";
      const tools = (await mcp.listTools()).tools;
      expect(tools.find(t => t.name === "search_pages")?._meta).toMatchObject({ ui: { resourceUri: viewUri, visibility: ["model"] } });
      expect((await mcp.readResource({ uri: viewUri })).contents[0]).toMatchObject({
        mimeType: "text/html;profile=mcp-app", text: expect.stringContaining("FuseBase results"),
        _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] } } },
      });
      const result = await mcp.readResource({ uri });
      expect(result.contents[0]).toMatchObject({
        mimeType: "text/html;profile=mcp-app", text: expect.stringContaining("Tool explorer"),
        _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] } } },
      });
      if (modern) expect(result).toMatchObject({ ttlMs: 300_000, cacheScope: "private" });
      else expect(result).not.toHaveProperty("ttlMs");
      const response = await mcp.callTool({ name: "search_tools", arguments: { name: "get_page_content" } });
      expect(response.content[0]).toMatchObject({ type: "text" });
      expect(response.structuredContent).toMatchObject({ results: [{ name: "get_page_content", required: ["workspaceId", "pageId"] }] });
    } finally { await session.close(); }
  });

  it("builds only core registrations on a fixed HTTP request, retaining validation and the full tier when selected", async () => {
    const { registeredTools } = await import("../../src/tools/registry.js");
    const buildClient = () => fakeClient();
    const fixed = createFusebaseServer({ stateless: true, buildClient });
    const all = createFusebaseServer({ stateless: true, allTools: true, buildClient });
    const filtered = createFusebaseServer({ stateless: true, buildClient, denyTools: ["delete_database"] });
    try {
      expect(registeredTools(fixed.server).size).toBe(36);
      expect(fixed.catalog.status()).toMatchObject({ totalTools: 32, activeTools: 32, canChangeTier: false });
      expect(fixed.catalog.inventory()).toEqual(filtered.catalog.inventory());
      expect(registeredTools(all.server).size).toBe(200);
      expect(all.catalog.status().activeTools).toBe(175);
      expect(() => createFusebaseServer({ stateless: true, buildClient, denyTools: ["typo"] })).toThrow("Unknown configured tool");
    } finally { await Promise.all([fixed.server.close(), all.server.close(), filtered.server.close()]); }
  });

  it("keeps skills and cached tool lists within the selected policy", async () => {
    for (const opts of [{ readOnly: true }, { starter: true }, { allowTools: ["check_version"] }]) {
      const session = await startServer(undefined, opts);
      try {
        const skills = new SkillsClient(session.mcp);
        if (opts.readOnly || opts.starter) {
          const listing = await skills.list();
          expect(listing.skills.map(skill => skill.frontmatter.name).sort()).toEqual(
            opts.starter ? ["fusebase-find", "fusebase-pages", "fusebase-tables"] : ["fusebase-find", "fusebase-pages"]);
          if (opts.starter) {
            const resources = await session.mcp.listResources();
            expect(resources.resources.some(item => item.uri.startsWith("ui://"))).toBe(true);
            expect(resources.resources.some(item => item.uri === "fusebase://workspaces")).toBe(false);
            expect((await session.mcp.listResourceTemplates()).resourceTemplates.map(t => t.uriTemplate)).toEqual(["skill://fusebase/{+path}"]);
            await expect(session.mcp.readResource({ uri: "fusebase://workspaces" })).rejects.toThrow();
            expect(session.mcp.getServerCapabilities()?.prompts).toBeUndefined();
          }
        } else {
          expect(skills.supported).toBe(false);
          expect(session.mcp.getServerCapabilities()?.extensions?.["io.modelcontextprotocol/tasks"]).toBeUndefined();
          expect((await session.mcp.callTool({ name: "check_version", arguments: {} })).structuredContent).toMatchObject({
            mcp: { features: { taskAfterMs: 0, backgroundReads: false } },
          });
          expect((await session.mcp.listResources()).resources.map(r => r.uri)).toEqual([status]);
        }
        if (modern) expect(await session.mcp.listTools()).toMatchObject({ ttlMs: 60_000, cacheScope: "private" });
      } finally { await session.close(); }
    }
  });
});

describe("resource notifications", () => {
  it("publishes only the confirmed native revision and never the preview", async () => {
    const markdownNote = vi.fn().mockResolvedValue({ globalId: "p", revision: 2 });
    const session = await startServer(fakeClient({ markdownNote }));
    const { mcp } = session;
    try {
      const uri = page + "-v3";
      const received: string[] = [];
      mcp.setNotificationHandler("notifications/resources/updated", n => { received.push(n.params.uri); });
      const subscription = modern ? await mcp.listen({ resourceSubscriptions: [uri] }) : undefined;
      if (!modern) await mcp.subscribeResource({ uri });
      const args = { ...append, contentVersion: "markdown_v3", revision: 1 };
      const preview = await session.callText("update_page_content", args);
      expect(JSON.parse(preview.text)).toMatchObject({ confirmationRequired: true, contentWritten: false });
      expect(markdownNote).not.toHaveBeenCalled();
      expect(received).toEqual([]);
      const write = await session.callText("update_page_content", { ...args, confirm: true });
      expect(JSON.parse(write.text)).toMatchObject({ revision: 2, contentWritten: true });
      await vi.waitFor(() => expect(received).toEqual([uri]));
      if (subscription) await subscription.close();
      else await mcp.unsubscribeResource({ uri });
    } finally { await session.close(); }
  });

  it("honors exact subscriptions and unsubscribe, skipping failures, other profiles and no-op tiers", async () => {
    const session = await startServer(fakeClient({
      appendPageContent: vi.fn().mockResolvedValueOnce({ success: false, error: "not saved" }).mockResolvedValue({ success: true }),
    }));
    const { mcp } = session;
    try {
      const received: string[] = [];
      mcp.setNotificationHandler("notifications/resources/updated", n => { received.push(n.params.uri); });
      expect(mcp.getServerCapabilities()?.resources?.subscribe).toBe(true);
      const watch = [status, page];
      const subscription = modern ? await mcp.listen({ resourceSubscriptions: watch }) : undefined;
      if (!modern) {
        await expect(mcp.subscribeResource({ uri: "fusebase://guides/index" })).rejects.toMatchObject({ code: -32602 });
        for (const uri of watch) await mcp.subscribeResource({ uri });
      }
      expect((await session.callText("append_page_content", append)).isError).toBe(true);
      await session.callText("append_page_content", { ...append, profile: "different" });
      await session.callText("append_page_content", { ...append, pageId: "other" });
      await session.callText("set_tool_tier", { tier: "core" });
      expect(received).toEqual([]);
      expect((await session.callText("append_page_content", append)).isError).toBe(false);
      await session.callText("set_tool_tier", { tier: "all" });
      await vi.waitFor(() => expect(received).toEqual([page, status]));
      if (subscription) await subscription.close();
      else for (const uri of watch) await mcp.unsubscribeResource({ uri });
      await session.callText("append_page_content", append);
      expect(received).toEqual([page, status]);
    } finally { await session.close(); }
  });

  it("notifies exactly the record updated through a workspace tool", async () => {
    const session = await startServer(fakeClient({
      updateTask: async () => ({ globalId: "task" }),
      updateDatabaseCell: async () => ({ success: true }),
    }), { tier: "all" });
    const { mcp } = session;
    try {
      const tasks = "fusebase://workspaces/space/tasks/task/description";
      const row = "fusebase://dashboards/d/views/v/rows/row";
      const received: string[] = [];
      const watch = [tasks, row, "fusebase://dashboards/d/views/another/rows/row"];
      mcp.setNotificationHandler("notifications/resources/updated", n => { received.push(n.params.uri); });
      const subscription = modern ? await mcp.listen({ resourceSubscriptions: watch }) : undefined;
      if (!modern) for (const uri of watch) await mcp.subscribeResource({ uri });
      const args = { dashboardId: "d", viewId: "v", rowUuid: "row", columnKey: "name", value: "updated" };
      expect((await session.callText("update_database_cell", args)).isError).toBe(false);
      expect((await session.callText("update_task", { workspaceId: "space", taskId: "task", description: "Done" })).isError).toBe(false);
      await vi.waitFor(() => expect(received).toEqual([row, tasks]));
      if (subscription) await subscription.close();
      else for (const uri of watch) await mcp.unsubscribeResource({ uri });
    } finally { await session.close(); }
  });

  it("routes per-request HTTP updates through one filtered stream without blocking calls at capacity one", async () => {
    const handle = await startHttpServer({
      host: "127.0.0.1", port: 0, allowedHosts: ["127.0.0.1"], allowedOrigins: [], maxSessions: 1, stateless: true,
    }, era => createFusebaseServer({
      buildClient: () => fakeClient({ appendPageContent: async () => ({ success: true }) }),
      stateless: true, subscriptions: era === "modern",
    }).server, { version: "test" });
    const client = new Client({ name: "watch", version: "1" }, { versionNegotiation: { mode: "auto" } });
    try {
      const base = `http://127.0.0.1:${handle.port}`;
      const received: string[] = [];
      client.setNotificationHandler("notifications/resources/updated", n => { received.push(n.params.uri); });
      await client.connect(new StreamableHTTPClientTransport(new URL(base + "/mcp")));
      const subscription = await client.listen({ resourceSubscriptions: [page] });
      expect(subscription.honoredFilter.resourceSubscriptions).toEqual([page]);
      expect((await fetch(base + "/ready")).status).toBe(200);
      expect((await client.callTool({ name: "append_page_content", arguments: append })).isError).toBeFalsy();
      await vi.waitFor(() => expect(received).toEqual([page]));
      await handle.close();
      await subscription.closed;
    } finally {
      await client.close();
      await handle.close();
    }
  });
});
