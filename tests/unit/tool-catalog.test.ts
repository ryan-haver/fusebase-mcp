import { afterEach, expect, it, vi } from "vitest";
import { createFusebaseServer } from "../../src/server.js";
import { fakeClient, startServer } from "./helpers/server.js";

let session: Awaited<ReturnType<typeof startServer>> | undefined;
afterEach(async () => { await session?.close(); session = undefined; });

it("rejects unknown tool inputs before applying optional write defaults or opening a connection", async () => {
  const buildClient = vi.fn();
  session = await startServer(undefined, { buildClient });
  for (const extra of [{ replcae: false }, { expectedContntHash: "a".repeat(64) }]) {
    const result = await session.callText("update_page_content", {
      workspaceId: "workspace", pageId: "page", markdown: "Only append me", ...extra,
    });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/unrecognized|unknown key/i);
  }
  expect(buildClient).not.toHaveBeenCalled();
  expect(session.catalog.search({ name: "update_page_content", limit: 1, offset: 0 })
    .results[0].inputSchema?.additionalProperties).toBe(false);
});

it("shows the same required inputs as the SDK for every tool, including nested schema defaults", async () => {
  session = await startServer();
  const result = await session.callText("search_tools", { query: "database rows", readOnly: true });
  expect(result.isError, result.text).toBe(false);
  expect(JSON.parse(result.text).results).toContainEqual(expect.objectContaining({ name: "get_database_rows", active: false, tier: "extended" }));
  const exact = await session.callText("search_tools", { name: "get_database_rows" });
  expect(JSON.parse(exact.text).results[0].inputSchema.properties).toHaveProperty("dashboardId");
  expect(session.catalog.status().activeTools).toBe(36);
  await session.callText("set_tool_tier", { tier: "all" });
  const { tools } = await session.mcp.listTools();
  for (const tool of tools) {
    expect(tool.outputSchema?.type, tool.name).toEqual("object");
    expect(tool.outputSchema?.required, tool.name).toEqual(expect.arrayContaining([expect.any(String)]));
    const match = session.catalog.search({ name: tool.name, limit: 1, offset: 0 }).results[0];
    expect(match.required, tool.name).toEqual(tool.inputSchema.required ?? []);
    expect(match.inputSchema, tool.name).toEqual(tool.inputSchema);
    expect(match.outputSchema, tool.name).toEqual(tool.outputSchema);
  }
});

it("filters discovery by connection without probing any accounts", async () => {
  session = await startServer();
  const call = async (connection: string, query: string) => {
    const { text } = await session!.callText("search_tools", { connection, query, limit: 25 });
    const { results } = JSON.parse(text);
    return results.map((item: { name: string }) => item.name);
  };
  expect(await call("gate", "page")).toContain("search_pages");
  expect(await call("dashboards", "relations")).toContain("list_database_relations");
  expect(await call("web", "task")).toContain("search_tasks");
  expect(await call("local", "guide")).toContain("search_guides");
  expect(await call("gate", "magic")).not.toContain("create_portal_magic_link");
  expect(await call("gate+web", "magic")).toEqual(["create_portal_magic_link"]);
  expect((await session.callText("search_tools", { name: "get_page_content", connection: "cli" })).isError).toBe(true);
});

it("paginates and ranks exact tool names first without loading extended tools", async () => {
  session = await startServer();
  const first = session.catalog.search({ query: "get_database_rows", limit: 1, offset: 0 });
  expect(first.results[0].name).toBe("get_database_rows");
  const page = session.catalog.search({ limit: 10, offset: 0 });
  expect(page).toMatchObject({ total: 200, nextOffset: 10, tier: "core" });
  expect(session.catalog.search({ limit: 10, offset: page.total - 6 })).toMatchObject({ nextOffset: null });
  expect((await session.callText("search_tools", { query: "test", name: "get_page" })).isError).toBe(true);
});

it("replaces a focused selection atomically and coalesces only real tool list changes", async () => {
  session = await startServer();
  const focus = (tools: string[]) => session!.callText("set_tool_tier", { tier: "focused", tools });
  expect((await focus(["get_org_usage", "get_org_usage", "get_page"])).isError).toBe(false);
  expect(session.catalog.status()).toMatchObject({ activeTools: 37, tier: "focused" });
  expect((await focus(["get_org_usage"])).isError).toBe(false);
  for (const tools of [[], ["get_page"], ["list_dashboards", "unavailable"]]) {
    expect((await focus(tools)).isError).toBe(true);
  }
  expect((await session.callText("set_tool_tier", { tier: "all", tools: ["get_org_usage"] })).isError).toBe(true);
  expect(session.catalog.status().activeTools).toBe(37);
  expect((await session.mcp.listTools()).tools.map(t => t.name)).toContain("get_org_usage");
  expect((await focus(["list_dashboards"])).isError).toBe(false);
  const names = (await session.mcp.listTools()).tools.map(t => t.name);
  expect(names).toContain("list_dashboards");
  expect(names).not.toContain("get_org_usage");
  expect(session.listChanged).toHaveLength(2);
});

it("limits tools, resources and prompts to an exact admin selection and reports real counts", async () => {
  session = await startServer(undefined, { allowTools: ["search_tools", "list_dashboards", "set_tool_tier"] });
  expect((await session.mcp.listTools()).tools.map(t => t.name).sort()).toEqual(["list_dashboards", "search_tools"]);
  expect((await session.callText("search_tools", { name: "get_page" })).isError).toBe(true);
  await expect(session.callText("get_page", { workspaceId: "ws", pageId: "id" })).rejects.toMatchObject({ code: -32602 });
  await expect(session.callText("set_tool_tier", { tier: "all" })).rejects.toMatchObject({ code: -32602 });
  expect(session.mcp.getServerCapabilities()?.prompts).toBeUndefined();
  expect(session.mcp.getServerCapabilities()?.completions).toBeUndefined();
  expect((await session.mcp.listResourceTemplates()).resourceTemplates).toEqual([]);
  expect((await session.mcp.listResources()).resources.map(r => r.uri)).toEqual(["fusebase://status"]);
  const status = (await session.mcp.readResource({ uri: "fusebase://status" })).contents[0];
  if (!("text" in status)) throw new Error("Expected a text status resource");
  expect(JSON.parse(String(status.text))).toMatchObject({ filtered: true, canChangeTier: false, totalTools: 2, activeTools: 2, coreTools: 1, extendedTools: 1 });
});

it("keeps denied tools out of every tier and discovery view", async () => {
  session = await startServer(undefined, { denyTools: ["delete_page", "list_dashboards"] });
  expect((await session.callText("set_tool_tier", { tier: "focused", tools: ["list_dashboards"] })).isError).toBe(true);
  await session.callText("set_tool_tier", { tier: "all" });
  expect(session.catalog.status()).toMatchObject({ activeTools: 197, coreTools: 35 });
  expect((await session.callText("search_tools", { name: "fusebase_direct_tool_call" })).isError).toBe(true);
  expect((await session.callText("search_tools", { name: "delete_page" })).isError).toBe(true);
  expect((await session.mcp.listTools()).tools.map(t => t.name)).not.toContain("list_dashboards");
});

it("restricts HTTP tool selection, profile changes and file output while allowing inline files", async () => {
  const download = vi.fn(async () => ({ base64: "YQ==", mime: "text/plain", size: 1, sha256: "ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb" }));
  session = await startServer(fakeClient({ downloadAttachment: download }), { remote: true });
  expect(session.catalog.status()).toMatchObject({ remote: true, profileLocked: true, activeTools: 33 });
  await session.callText("set_tool_tier", { tier: "all" });
  const active = (await session.mcp.listTools()).tools.map(t => t.name);
  expect(active).toContain("list_dashboards");
  expect(active).toContain("get_page");
  for (const tool of ["refresh_auth", "list_agent_profiles", "switch_active_profile", "fusebase_direct_tool_call", "fusebase_token_create", "fusebase_cli_status", "create_portal_magic_link", "invite_portal_client", "attach_gate_file"]) {
    expect(active).not.toContain(tool);
    expect((await session.callText("search_tools", { name: tool })).isError).toBe(true);
    expect((await session.callText("set_tool_tier", { tier: "focused", tools: [tool] })).isError).toBe(true);
  }
  const file = { workspaceId: "ws", attachmentId: "att", filename: "x.txt" };
  for (const args of [{ saveToDisk: true }, { outputPath: "x.txt" }]) {
    expect((await session.callText("download_attachment", { ...file, ...args })).isError).toBe(true);
  }
  expect(download).not.toHaveBeenCalled();
  expect((await session.callText("download_attachment", file)).isError).toBe(false);
  expect(download).toHaveBeenCalledOnce();
});

it.each([{ lockProfile: true }, { readOnly: true }, { remote: true }])("enforces profile selection before building any other client %j", async policy => {
  const buildClient = vi.fn(() => fakeClient({ listWorkspaces: async () => [] }));
  session = await startServer(undefined, { initialProfile: "named", buildClient, ...policy });
  const tools = (await session.mcp.listTools()).tools.map(t => t.name);
  expect(tools).not.toContain("switch_active_profile");
  expect(tools).not.toContain("list_agent_profiles");
  for (const name of ["list_workspaces", "check_session_health"]) {
    const response = await session.callText(name, { profile: "default" });
    expect(response.isError).toBe(true);
    expect(response.text).toMatch(/locked/);
  }
  expect(buildClient).not.toHaveBeenCalled();
  await session.callText("list_workspaces");
  expect(buildClient).toHaveBeenCalledWith("named");
});

it("rejects contradictory, unknown and empty configurations", () => {
  for (const settings of [
    { allowTools: ["unknown"] }, { denyTools: ["unknown"] }, { allowTools: [] },
    { allowTools: ["get_page"], denyTools: ["get_page"] },
    { allowTools: ["delete_page"], readOnly: true },
  ]) expect(() => createFusebaseServer({ buildClient: () => fakeClient(), ...settings })).toThrow(/tool/i);
});
