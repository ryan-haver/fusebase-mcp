import { afterEach, describe, expect, it, vi } from "vitest";
import { FusebaseCliManager } from "../../src/cli-manager.js";
import { FusebaseClient } from "../../src/client.js";
import { FusebaseGateBridge } from "../../src/gate-bridge.js";
import { fakeClient, startServer } from "./helpers/server.js";

let server: Awaited<ReturnType<typeof startServer>> | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
  vi.restoreAllMocks();
});

const workspaceId = "space";
const task = { workspaceId, taskListId: "list", title: "Review the agenda" };
const page = { workspaceId, pageId: "page" };

describe("task receipts", () => {
  it("exposes the reusable task ID, keeping the upstream fields available", async () => {
    const createTask = vi.fn().mockResolvedValueOnce({ task: { globalId: "abc", id: 42, title: task.title } })
      .mockResolvedValueOnce({ id: 42 });
    server = await startServer(fakeClient({ createTask, updateTask: async () => undefined, deleteTask: async () => undefined }));
    await server.mcp.listTools();
    const created = await server.mcp.callTool({ name: "create_task", arguments: task });
    expect(created.structuredContent).toMatchObject({ taskId: "abc", workspaceId, id: 42, title: task.title, success: true });
    const numeric = await server.mcp.callTool({ name: "create_task", arguments: task });
    expect(numeric.structuredContent).toMatchObject({ taskId: "42", id: 42 });
    const target = { workspaceId, taskId: "abc" };
    const updated = await server.mcp.callTool({ name: "update_task", arguments: { ...target, completed: false } });
    expect(updated.structuredContent).toMatchObject({ ...target, success: true });
    const removed = await server.mcp.callTool({ name: "delete_task", arguments: target });
    expect(removed.structuredContent).toMatchObject({ ...target, success: true });
    expect(removed.content).toMatchObject([{ text: expect.stringContaining("abc deleted") }]);
  });

  it("does not present ambiguous or failed writes as successes", async () => {
    const createTask = vi.fn().mockResolvedValueOnce({ task: { id: {} } }).mockResolvedValueOnce({ task: { id: 42, success: false } });
    const updateTask = vi.fn().mockResolvedValue({ task: { globalId: "different" } });
    server = await startServer(fakeClient({ createTask, updateTask }));
    expect((await server.callText("create_task", { ...task, title: " " })).isError).toBe(true);
    expect(createTask).not.toHaveBeenCalled();
    for (let i = 0; i < 2; i++) expect((await server.callText("create_task", task)).isError).toBe(true);
    expect((await server.callText("update_task", { workspaceId, taskId: "abc", completed: true })).isError).toBe(true);
    expect(updateTask).toHaveBeenCalledOnce();
  });
});

describe("page receipts", () => {
  it("retains legacy text alongside structured receipts", async () => {
    const client = fakeClient({ getCookie: () => "", gateBridge: { hasGate: true },
      appendPageContent: async () => ({ success: true }), deletePage: async () => undefined });
    server = await startServer(client);
    await server.mcp.listTools();
    for (const name of ["append_page_content", "update_page_content"]) {
      const args = { ...page, markdown: "# Changes", ...(name === "update_page_content" ? { replace: false } : {}) };
      const result = await server.mcp.callTool({ name, arguments: args });
      expect(result.content).toMatchObject([{ text: expect.stringMatching(/append/i) }]);
      expect(result.structuredContent).toMatchObject({ workspaceId, id: "page", contentVersion: "v2", contentWritten: true });
    }
    expect((await server.callText("update_page", { ...page, title: "New" })).text).toContain("web session");
    const deleted = await server.mcp.callTool({ name: "delete_page", arguments: page });
    expect(deleted.structuredContent).toMatchObject({ ...page, success: true });
  });

  it("checks the creation target before writing any content", async () => {
    const createPage = vi.fn().mockResolvedValueOnce({ globalId: " " })
      .mockResolvedValueOnce({ globalId: "wrong", workspaceId: "other" });
    const appendPageContent = vi.fn();
    server = await startServer(fakeClient({ getCookie: () => "", createPage, appendPageContent }));
    for (let i = 0; i < 2; i++) {
      const result = await server.callText("create_page", { workspaceId, title: "New", markdown: "Content" });
      expect(result).toMatchObject({ isError: true, text: expect.stringContaining("list_pages") });
    }
    expect(appendPageContent).not.toHaveBeenCalled();
  });

  it("checks the workspace before discarding the Gate envelope", async () => {
    const gateBridge = new FusebaseGateBridge({ gateToken: "fixture", useEnvironment: false });
    const tool = vi.spyOn(gateBridge, "toolCall").mockResolvedValue({
      data: { workspaceId: "other", note: { globalId: "p", revision: 1, markdown: "text" } },
    });
    server = await startServer(new FusebaseClient({ host: "test.invalid", gateBridge, orgId: "org", autoRefresh: false }));
    for (const contentVersion of ["v2", "markdown_v3"]) {
      const result = await server.callText("create_page", { workspaceId, title: "New", markdown: "Content", contentVersion });
      expect(result).toMatchObject({ isError: true, text: expect.stringMatching(/workspace ID/i) });
    }
    expect(tool).toHaveBeenCalledTimes(2);
  });
});

describe("extended output contracts", () => {
  it("retains one-time credentials once in text and returns separate receipts", async () => {
    const sentinel = "unit-test-single-use-example";
    const email = "sample@example.invalid";
    const invitation = { portalId: "portal-id", email, isFullAccess: false };
    const secret = vi.spyOn(FusebaseCliManager, "createSecret").mockResolvedValue({
      success: true, exitCode: 0, stdout: sentinel, stderr: "",
    });
    server = await startServer(fakeClient({
      createToken: async () => ({ token: sentinel }),
      invitePortalClient: async () => ({ userId: 42, magicLink: sentinel }),
      getPortalMagicLink: async () => ({ url: sentinel }),
    }), { tier: "all" });
    const cases: [string, Record<string, unknown>, Record<string, unknown>][] = [
      ["fusebase_token_create", { name: "unit", scopes: [], permissions: ["notes.read"] },
        { delivery: "text", permissionCount: 1, scopeCount: 0 }],
      ["invite_portal_client", invitation, { userId: 42, portalId: "portal-id", hasSignInLink: true, isFullAccess: false }],
      ["create_portal_magic_link", { portalId: "portal-id", email }, { portalId: "portal-id", delivery: "text" }],
      ["fusebase_cli_secret_create", { appPath: "test", key: "SAMPLE" }, { success: true, exitCode: 0 }],
    ];
    for (const [name, args, receipt] of cases) {
      const result = await server.mcp.callTool({ name, arguments: args });
      expect(result.isError, name).toBeFalsy();
      expect(result.structuredContent, name).toEqual(receipt);
      expect(JSON.stringify(result).split(sentinel)).toHaveLength(2);
    }
    expect(secret).toHaveBeenCalledOnce();
  });

  it("keeps typed counts, variable shaped responses, partial errors and ordinary text together", async () => {
    const flow = { id: "flow", displayName: "Example" };
    server = await startServer(fakeClient({
      getFileCount: async () => ({ count: 0 }),
      getAutomationFlow: async () => flow,
      postComment: async () => ({ id: "c" }),
      createDatabase: async () => ({ data: { global_id: "saved-db", dashboards: [] } }),
      gateBridge: { toolCall: async () => false },
    }), { tier: "all" });
    const read = (name: string, args: Record<string, unknown>) => server!.mcp.callTool({ name, arguments: args });
    expect(await read("get_file_count", { workspaceId })).toMatchObject({
      content: [{ type: "text", text: "Total files: 0" }], structuredContent: { count: 0, workspaceId },
    });
    expect(await read("get_automation_flow", { flowId: "flow" })).toMatchObject({
      content: [{ type: "text", text: JSON.stringify(flow) }], structuredContent: { flow },
    });
    expect((await read("fusebase_post_comment", { ...page, text: "test" })).structuredContent)
      .toEqual({ ...page, result: { id: "c" } });
    expect(await read("fusebase_swarm_init", { title: "test" })).toMatchObject({
      isError: true, structuredContent: { success: false, created: { databaseId: "saved-db" } },
    });
    expect(await read("fusebase_direct_tool_call", { opId: "example", applyDefaults: false })).toMatchObject({
      content: [{ type: "text", text: "false" }], structuredContent: { result: false },
    });
  });
});

describe("CSV windows", () => {
  it("returns the entire export by default and detects changes across opted-in chunks", async () => {
    const csv = 'name,body\r\n"😀","one\r\ntwo"\r\n';
    const exportCSV = vi.fn().mockResolvedValue({ success: true, csv });
    const args = { dashboardId: "d", viewId: "v" };
    server = await startServer(fakeClient({ exportCSV }), { tier: "all" });
    await server.mcp.listTools();
    const read = (params = {}) => server!.mcp.callTool({ name: "export_csv", arguments: { ...args, ...params } });
    const whole = await read();
    expect(whole.content).toMatchObject([{ text: csv }]);
    expect(whole.structuredContent).toMatchObject({ ...args, format: "csv", delimiter: ",", offset: 0, nextOffset: null });
    const contentHash = (whole.structuredContent as { contentHash: string }).contentHash;
    const first = await read({ maxLength: 13 });
    expect(first.content).toMatchObject([{ text: 'name,body\r\n"😀' }, { text: expect.stringContaining('"nextOffset":13') }]);
    const next = { contentHash, offset: 13 };
    expect((await read(next)).content).toMatchObject([{ text: '","one\r\ntwo"\r\n' }, { text: expect.stringContaining('"nextOffset":null') }]);
    exportCSV.mockResolvedValueOnce({ success: true, csv: csv + "change" });
    expect((await read(next)).isError).toBe(true);
  });
});
