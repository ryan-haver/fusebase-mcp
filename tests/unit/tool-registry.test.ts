import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

vi.mock("../../src/yjs-ws-writer.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/yjs-ws-writer.js")>();
  return { ...actual, writeContentViaWebSocket: vi.fn(async () => ({ success: true })) };
});

import { writeContentViaWebSocket } from "../../src/yjs-ws-writer.js";
import { fakeClient, startServer } from "./helpers/server.js";

const DESTRUCTIVE_NAME = /(^|_)(delete|revoke|remove|unlink)(_|$)/;

let session: Awaited<ReturnType<typeof startServer>> | undefined;
afterEach(async () => {
  await session?.close();
  session = undefined;
  vi.mocked(writeContentViaWebSocket).mockClear();
});

describe("tool tiers", () => {
  it("preserves the created app page id and recovery advice when a write throws", async () => {
    const createPage = vi.fn(async () => ({ globalId: "created", title: "Test" }));
    session = await startServer(fakeClient({ createPage }), { tier: "all" });
    const args = { workspaceId: "ws", title: "Test", appUrl: "invalid" };
    expect((await session.callText("create_interactive_app_page", args)).isError).toBe(true);
    expect(createPage).not.toHaveBeenCalled();
    vi.mocked(writeContentViaWebSocket).mockRejectedValueOnce(new Error("Timeout token=hidden"));
    const result = await session.callText("create_interactive_app_page", { ...args, appUrl: "https://example.test/" });
    expect(result.isError).toBe(true);
    expect(result.text).not.toContain("hidden");
    expect(JSON.parse(result.text)).toMatchObject({ id: "created", contentWritten: false, recovery: expect.stringContaining("Page created") });
  });

  it("registers 36 core tools and 200 after set_tool_tier(all), with unique names", async () => {
    session = await startServer();
    expect((await session.mcp.listTools()).tools).toHaveLength(36);
    const res = await session.callText("set_tool_tier", { tier: "all" });
    expect(res.isError).toBe(false);
    const { tools } = await session.mcp.listTools();
    const names = tools.map(t => t.name);
    expect(tools.filter(t => !t.outputSchema).map(t => t.name)).toEqual([]);
    expect(names).toHaveLength(200);
    expect(new Set(names).size).toBe(200);
  });

  it("is idempotent when set_tool_tier(all) is called twice", async () => {
    session = await startServer();
    await session.callText("set_tool_tier", { tier: "all" });
    await session.callText("set_tool_tier", { tier: "all" });
    expect((await session.mcp.listTools()).tools).toHaveLength(200);
  });

  // Regression: a tier change must publish one notification, not one per tool.
  it("sends a single tools/list_changed notification per tier switch (MCP-3)", async () => {
    session = await startServer();
    await session.callText("set_tool_tier", { tier: "all" });
    await new Promise((r) => setTimeout(r, 50));
    expect(session.listChanged).toHaveLength(1);
  });

  // Regression: shrinking the tool list must work without restarting.
  it("can switch back to the core tier (MCP-3)", async () => {
    session = await startServer();
    await session.callText("set_tool_tier", { tier: "all" });
    await session.callText("set_tool_tier", { tier: "core" });
    expect((await session.mcp.listTools()).tools).toHaveLength(36);
  });

  it("rejects disabled extended tools and re-enables them without duplicate registrations", async () => {
    const getOrgUsage = vi.fn(async () => ({ used: 1 }));
    session = await startServer(fakeClient({ getOrgUsage }), { tier: "all" });
    await session.callText("set_tool_tier", { tier: "core" });
    await expect(session.callText("get_org_usage")).rejects.toMatchObject({ code: -32602, message: "Tool get_org_usage disabled" });
    expect(getOrgUsage).not.toHaveBeenCalled();
    await session.callText("set_tool_tier", { tier: "all" });
    expect((await session.callText("get_org_usage")).isError).toBe(false);
    expect(getOrgUsage).toHaveBeenCalledTimes(1);
    expect((await session.mcp.listTools()).tools).toHaveLength(200);
  });

  it("sends one notification in either direction and none for a no-op", async () => {
    session = await startServer();
    for (const tier of ["core", "all", "all", "core", "core", "all"]) {
      await session.callText("set_tool_tier", { tier });
    }
    await new Promise((r) => setTimeout(r, 50));
    expect(session.listChanged).toHaveLength(3);
  });

  it("describes set_tool_tier with the real tool counts (MCP-5)", async () => {
    session = await startServer();
    const tool = (await session.mcp.listTools()).tools.find((t) => t.name === "set_tool_tier");
    expect(tool?.description).toContain("36");
    expect(tool?.description).toContain("200");
  });
});

describe("tool annotations", () => {
  // Every exposed tool must advertise its effects to MCP clients.
  it("marks every delete/revoke/remove/unlink tool with destructiveHint (MCP-1)", async () => {
    session = await startServer(undefined, { tier: "all" });
    const tools = (await session.mcp.listTools()).tools.filter((t) => DESTRUCTIVE_NAME.test(t.name));
    expect(tools.length).toBeGreaterThan(0);
    expect(tools.filter((t) => t.annotations?.destructiveHint !== true).map((t) => t.name)).toEqual([]);
  });

  it("declares readOnlyHint or destructiveHint on every tool (MCP-1)", async () => {
    session = await startServer(undefined, { tier: "all" });
    const missing = (await session.mcp.listTools()).tools
      .filter((t) => t.annotations?.readOnlyHint === undefined && t.annotations?.destructiveHint === undefined)
      .map((t) => t.name);
    expect(missing).toEqual([]);
  });

  it("distinguishes reads and additions from mixed or destructive operations", async () => {
    session = await startServer(undefined, { tier: "all" });
    const tools = (await session.mcp.listTools()).tools;
    const hints = (name: string) => tools.find((t) => t.name === name)?.annotations;
    expect(hints("list_pages")).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true });
    expect(hints("create_page")).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
    for (const name of ["delete_page", "update_page_content", "download_attachment", "execute_isolated_sql", "fusebase_direct_tool_call", "fusebase_cli_deploy"]) {
      expect(hints(name), name).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    }
    expect(hints("set_tool_tier")).toMatchObject({ readOnlyHint: false, openWorldHint: false, idempotentHint: true });
  });
});

describe("resources and prompts", () => {
  it("lists four static resources, two apps, four workflow guides, ten templates and 17 prompts", async () => {
    session = await startServer();
    expect((await session.mcp.listResources()).resources).toHaveLength(10);
    expect((await session.mcp.listResourceTemplates()).resourceTemplates).toHaveLength(10);
    expect((await session.mcp.listPrompts()).prompts).toHaveLength(17);
  });

  // MCP prompt arguments arrive as strings, including counts.
  it("accepts numeric prompt arguments sent as strings (MCP-6)", async () => {
    session = await startServer();
    const res = await session.mcp.getPrompt({ name: "crm-seed-demo-data", arguments: { companyCount: "5", dealsPerCompany: "3" } });
    expect(JSON.stringify(res.messages)).toContain("insert 5 realistic demo companies");
    expect(JSON.stringify(res.messages)).toContain("insert 15 deals");
  });

  it.each(["", " ", "five", "0", "-1", "1.5", "9007199254740992"])("rejects invalid prompt count %j", async (companyCount) => {
    session = await startServer();
    await expect(session.mcp.getPrompt({ name: "crm-seed-demo-data", arguments: { companyCount } })).rejects.toThrow();
  });

  it("keeps the default CRM counts when arguments are omitted", async () => {
    session = await startServer();
    const res = await session.mcp.getPrompt({ name: "crm-seed-demo-data" });
    expect(JSON.stringify(res.messages)).toContain("insert 3 realistic demo companies");
    expect(JSON.stringify(res.messages)).toContain("insert 6 deals");
  });
});

describe("input validation", () => {
  it("rejects a call with missing required arguments as an error result", async () => {
    session = await startServer();
    const res = await session.callText("get_page", {});
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/invalid/i);
  });
});

describe("download_attachment (SEC-2)", () => {
  let outside: string;
  let downloads: string;
  const originalDir = process.env.FUSEBASE_DOWNLOAD_DIR;
  beforeEach(() => {
    outside = fs.mkdtempSync(path.join(os.tmpdir(), "fusebase-sec2-out-"));
    downloads = fs.mkdtempSync(path.join(os.tmpdir(), "fusebase-sec2-dl-"));
    process.env.FUSEBASE_DOWNLOAD_DIR = downloads;
  });
  afterEach(() => {
    if (originalDir === undefined) delete process.env.FUSEBASE_DOWNLOAD_DIR;
    else process.env.FUSEBASE_DOWNLOAD_DIR = originalDir;
    fs.rmSync(outside, { recursive: true, force: true });
    fs.rmSync(downloads, { recursive: true, force: true });
  });

  // Mirrors FusebaseClient.downloadAttachment: with toFile it streams to disk and returns no base64.
  const client = () => fakeClient({
    downloadAttachment: async (_ws: string, _att: string, _name: string, opts: { toFile?: string } = {}) => {
      if (opts.toFile) {
        fs.mkdirSync(path.dirname(opts.toFile), { recursive: true });
        fs.writeFileSync(opts.toFile, "payload");
        return { base64: "", mime: "application/octet-stream", size: 7, sha256: "239f59ed55e737c77147cf55ad0c1b030b6d7ee748a7426952f9b852d5a935e5", savedPath: opts.toFile };
      }
      return { base64: Buffer.from("payload").toString("base64"), mime: "application/octet-stream", size: 7, sha256: "239f59ed55e737c77147cf55ad0c1b030b6d7ee748a7426952f9b852d5a935e5" };
    },
  });

  it("refuses an outputPath outside the download directory", async () => {
    session = await startServer(client());
    const target = path.join(outside, "written-by-tool.bin");
    const res = await session.callText("download_attachment", {
      workspaceId: "ws", attachmentId: "att", filename: "x.bin", saveToDisk: true, outputPath: target,
    });
    expect(fs.existsSync(target)).toBe(false);
    expect(res.isError).toBe(true);
  });

  it.each(["../escape.bin", "..\\escape.bin", "sub/../../escape.bin"])("keeps a traversal filename %j inside the download directory", async (filename) => {
    session = await startServer(client());
    const res = await session.callText("download_attachment", { workspaceId: "ws", attachmentId: "att", filename, saveToDisk: true });
    expect(res.isError).toBe(false);
    const saved = JSON.parse(res.text).savedPath as string;
    expect(saved.startsWith(downloads + path.sep)).toBe(true);
    expect(fs.readFileSync(saved, "utf-8")).toBe("payload");
  });

  it("writes a relative outputPath inside the download directory", async () => {
    session = await startServer(client());
    const res = await session.callText("download_attachment", {
      workspaceId: "ws", attachmentId: "att", filename: "x.bin", saveToDisk: true, outputPath: "reports/q3.bin",
    });
    expect(res.isError).toBe(false);
    expect(fs.readFileSync(path.join(downloads, "reports", "q3.bin"), "utf-8")).toBe("payload");
  });
});

describe("update_page_content", () => {
  // CON-9a: whitespace-only markdown parses to [] and replace=true wipes the page.
  it("refuses to replace a page with empty content (CON-9a)", async () => {
    session = await startServer();
    const res = await session.callText("update_page_content", { workspaceId: "ws", pageId: "p", markdown: "   \n  " });
    expect(writeContentViaWebSocket).not.toHaveBeenCalled();
    expect(res.isError).toBe(true);
  });

  // COR-12: in token-only mode (no cookie) it still tries the cookie WebSocket writer.
  it("does not attempt a cookie WebSocket write in token-only mode (COR-12)", async () => {
    session = await startServer(fakeClient({ getCookie: () => "" }));
    await session.callText("update_page_content", { workspaceId: "ws", pageId: "p", markdown: "# Hello" });
    expect(writeContentViaWebSocket).not.toHaveBeenCalledWith(expect.anything(), "ws", "p", "", expect.anything(), expect.anything());
  });

  it("writes parsed markdown blocks through the WebSocket writer", async () => {
    session = await startServer();
    const res = await session.callText("update_page_content", { workspaceId: "ws", pageId: "p", markdown: "# Hello\n\nWorld" });
    expect(res.isError).toBe(false);
    expect(writeContentViaWebSocket).toHaveBeenCalledTimes(1);
    const blocks = vi.mocked(writeContentViaWebSocket).mock.calls[0][4];
    expect(blocks).toHaveLength(2);
  });
});

describe("page writes in token-only mode (COR-12)", () => {
  const tokenOnly = (overrides: Record<string, unknown> = {}) =>
    fakeClient({ getCookie: () => "", appendPageContent: vi.fn(async () => ({ success: true })), ...overrides });

  it("explains that replace needs a session cookie", async () => {
    session = await startServer(tokenOnly());
    const res = await session.callText("update_page_content", { workspaceId: "ws", pageId: "p", markdown: "# Hi" });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/session cookie/);
  });

  it("appends markdown through Gate when replace is false", async () => {
    const client = tokenOnly();
    session = await startServer(client);
    const res = await session.callText("update_page_content", { workspaceId: "ws", pageId: "p", markdown: "# Hi", replace: false });
    expect(res.isError).toBe(false);
    expect(client.appendPageContent).toHaveBeenCalledWith("ws", "p", { markdown: "# Hi" });
    expect(writeContentViaWebSocket).not.toHaveBeenCalled();
  });

  it("writes a new page's markdown through Gate in create_page", async () => {
    const client = tokenOnly({ createPage: async () => ({ globalId: "new", title: "T", createdAt: 0 }) });
    session = await startServer(client);
    const res = await session.callText("create_page", { workspaceId: "ws", title: "T", markdown: "# Hi" });
    expect(res.isError).toBe(false);
    expect(JSON.parse(res.text).contentWritten).toBe(true);
    expect(client.appendPageContent).toHaveBeenCalledWith("ws", "new", { markdown: "# Hi", preparedGate: { format: "html", content: "<h1>Hi</h1>" } });
  });

  it("reports create_page as an error when the content could not be written", async () => {
    const client = tokenOnly({
      createPage: async () => ({ globalId: "new", title: "T", createdAt: 0 }),
      appendPageContent: vi.fn(async () => ({ success: false, error: "gate down" })),
    });
    session = await startServer(client);
    const res = await session.callText("create_page", { workspaceId: "ws", title: "T", markdown: "# Hi" });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/"id": "new"/);
  });
});

describe("update_page_content: deliberate clear (CON-9a)", () => {
  it("clears the page when allowEmpty is set", async () => {
    session = await startServer();
    const res = await session.callText("update_page_content", { workspaceId: "ws", pageId: "p", markdown: "", allowEmpty: true });
    expect(res.isError).toBe(false);
    expect(vi.mocked(writeContentViaWebSocket).mock.calls[0][4]).toEqual([]);
  });
});

describe("isolated SQL writes need an explicit stage (COR-11)", () => {
  it.each([
    ["execute_isolated_sql", { storeId: "s", sql: "DELETE FROM t" }],
    ["insert_isolated_sql_row", { storeId: "s", table: "t", row: { a: 1 } }],
    ["batch_insert_isolated_sql_rows", { storeId: "s", table: "t", rows: [{ a: 1 }] }],
    ["apply_isolated_sql_migrations", { storeId: "s", bundle: { version: 1, migrations: [] } }],
  ])("%s rejects a call without stage", async (name, args) => {
    session = await startServer(undefined, { tier: "all" });
    const res = await session.callText(name, args);
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/stage/);
  });
});

describe("check_session_health (COR-19)", () => {
  // A profile with no stored files keeps the test hermetic (no real data/ credentials).
  const args = { profile: "unit-test-no-such-profile" };
  const bridge = (identity: () => Promise<unknown>) => ({ isConfigured: true, hasGate: true, whoami: identity });

  it("does not report a working web session as expired when the Gate token is bad", async () => {
    session = await startServer(fakeClient({
      gateBridge: bridge(async () => { throw new Error("UNAUTHORIZED: Invalid token"); }),
      listWebWorkspaces: async () => [{ workspaceId: "ws1" }, { workspaceId: "ws2" }],
    }));
    const res = JSON.parse((await session.callText("check_session_health", args)).text);
    expect(res.authenticated).toBe(true);
    expect(res.workspaceCount).toBe(2);
    expect(res.status).toBe("WARNING");
    expect(res.gateConnected).toBe(false);
    expect(res.gateError).toMatch(/Invalid token/);
  });

  it("reports EXPIRED only when every configured route fails", async () => {
    session = await startServer(fakeClient({
      gateBridge: bridge(async () => { throw new Error("UNAUTHORIZED"); }),
      listWebWorkspaces: async () => { throw new Error("401 Unauthorized"); },
    }));
    const res = JSON.parse((await session.callText("check_session_health", args)).text);
    expect(res.authenticated).toBe(false);
    expect(res.status).toBe("EXPIRED");
  });
});
