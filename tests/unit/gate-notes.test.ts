import { afterEach, describe, expect, it, vi } from "vitest";
import { FusebaseClient } from "../../src/client.js";
import { FusebaseGateBridge } from "../../src/gate-bridge.js";
import { collectGateFolders } from "../../src/gate-notes.js";
import { startServer } from "./helpers/server.js";

vi.mock("../../src/runtime-data.js", async (load) => ({
  ...await load<typeof import("../../src/runtime-data.js")>(), atomicWrite: vi.fn(),
}));

function setup(cookie?: string) {
  const gateBridge = new FusebaseGateBridge({ gateToken: "fixture", useEnvironment: false });
  const call = vi.spyOn(gateBridge, "toolCall").mockRejectedValue(new Error("Unexpected call"));
  const client = new FusebaseClient({ host: "notes.invalid", orgId: "o", cookie, autoRefresh: false, gateBridge: cookie ? undefined : gateBridge });
  return { call, client };
}
let server: Awaited<ReturnType<typeof startServer>> | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
  vi.restoreAllMocks();
});

const workspaceId = "ws";
const parent = { globalId: "p", title: "Parent", parentId: "default" };
const child = { globalId: "c", title: "Child", parentId: "p" };

describe("Gate page metadata writes", () => {
  const exact = { applyDefaults: false };
  const args = { workspaceId, pageId: "old" };
  it("supports moves in place and across workspaces without a title-based lookup", async () => {
    const { client, call } = setup();
    server = await startServer(client);
    call.mockResolvedValueOnce({ data: { workspaceId, note: { globalId: "old", parentId: "default" } } })
      .mockResolvedValueOnce({ workspaceId: "next", note: { globalId: "new" } });
    const root = await server.callText("move_page", { ...args, folderId: "root" });
    expect(JSON.parse(root.text)).toMatchObject({ pageId: "old", idChanged: false, destinationFolderId: "default" });
    expect(call).toHaveBeenNthCalledWith(1, "moveWorkspaceNote", {
      orgId: "o", workspaceId, noteId: "old", body: { targetFolderId: "default" },
    }, "gate", exact);
    const result = await server.callText("move_page", { ...args, targetWorkspaceId: "next", previewVersion: "v1" });
    expect(JSON.parse(result.text)).toMatchObject({ pageId: "new", idChanged: true, destinationWorkspaceId: "next" });
    expect(call).toHaveBeenNthCalledWith(2, "moveWorkspaceNote", {
      orgId: "o", workspaceId, noteId: "old", body: { targetWorkspaceId: "next", previewVersion: "v1" },
    }, "gate", exact);
  });

  it("rejects conflicting destinations before sending anything, and does not replay ambiguous moves", async () => {
    const { client, call } = setup();
    server = await startServer(client);
    for (const params of [{ folderId: "a", parentId: "b" }, { folderId: "a", targetWorkspaceId: "b" }]) {
      expect((await server.callText("move_page", { ...args, ...params })).isError).toBe(true);
    }
    expect(call).not.toHaveBeenCalled();
    call.mockResolvedValueOnce({ workspaceId: "wrong", note: { globalId: "new" } });
    expect((await server.callText("move_page", { ...args, targetWorkspaceId: "next" })).text).toMatch(/verify the destination/);
    expect(call).toHaveBeenCalledOnce();
  });

  it("uses duplicate for in-place copies and copy for an explicit destination", async () => {
    const { client, call } = setup();
    server = await startServer(client, { tier: "all" });
    call.mockResolvedValueOnce({ note: child }).mockResolvedValueOnce({ workspaceId, note: parent });
    const duplicate = await server.callText("copy_page", args);
    expect(JSON.parse(duplicate.text)).toMatchObject({ sourcePageId: "old", pageId: "c", destinationFolderId: "p" });
    expect(call).toHaveBeenNthCalledWith(1, "duplicateWorkspaceNote", { orgId: "o", workspaceId, noteId: "old" }, "gate", exact);
    expect((await server.callText("copy_page", { ...args, folderId: "default" })).isError).toBe(false);
    expect(call).toHaveBeenNthCalledWith(2, "copyWorkspaceNote", {
      orgId: "o", workspaceId, noteId: "old", body: { targetFolderId: "default" },
    }, "gate", exact);
  });

  it("requires a complete confirmation for Trash, without attempting a permanent delete", async () => {
    const { client, call } = setup();
    server = await startServer(client, { tier: "all" });
    for (const itemIds of [[], ["a", "a"], [" "], Array(101).fill("a")]) {
      expect((await server.callText("trash_workspace_items", { workspaceId, itemIds })).isError).toBe(true);
    }
    expect(call).not.toHaveBeenCalled();
    call.mockResolvedValueOnce({ itemIds: ["b"] }).mockResolvedValueOnce({ itemIds: ["b", "a"] });
    const trash = () => server!.callText("trash_workspace_items", { workspaceId, itemIds: ["a", "b"] });
    expect((await trash()).isError).toBe(true);
    expect(JSON.parse((await trash()).text)).toMatchObject({ permanent: false, itemIds: ["a", "b"] });
    expect(call).toHaveBeenLastCalledWith("trashWorkspaceItems", { orgId: "o", workspaceId, body: { itemIds: ["a", "b"] } }, "gate", exact);
  });

  it("can add and remove tags without needing to know the whole tag set", async () => {
    const { client, call } = setup();
    server = await startServer(client);
    call.mockResolvedValue({ success: true });
    const params = { ...args, tags: [" Team ", "Team"] };
    expect((await server.callText("update_page_tags", params)).isError).toBe(true);
    expect(call).not.toHaveBeenCalled();
    for (const mode of ["add", "remove"]) {
      expect((await server.callText("update_page_tags", { ...params, mode })).isError).toBe(false);
    }
    expect(call).toHaveBeenCalledTimes(2);
    expect(call).toHaveBeenNthCalledWith(1, "addWorkspaceNoteTag", { orgId: "o", workspaceId, noteId: "old", body: { tag: "Team" } }, "gate", exact);
    expect(call).toHaveBeenNthCalledWith(2, "removeWorkspaceNoteTag", { orgId: "o", workspaceId, noteId: "old", tag: "Team" }, "gate", exact);
  });
});

describe("current Gate notes and files", () => {
  it("follows folder cursors and nests out-of-order children, including across pages", async () => {
    const { client, call } = setup();
    call.mockResolvedValueOnce({ data: { folders: [child], nextCursor: "cursor" } })
      .mockResolvedValueOnce({ folders: [parent, child], nextCursor: null });
    server = await startServer(client);
    const result = await server.callText("list_folders", { workspaceId });
    expect(JSON.parse(result.text)).toEqual([
      expect.objectContaining({ id: "p", hasChildren: true, children: [expect.objectContaining({ id: "c" })] }),
    ]);
    expect(call).toHaveBeenNthCalledWith(2, "listWorkspaceNoteFolders", { workspaceId, folderCursor: "cursor" });
  });

  it("keeps folders whose parent is invisible, but rejects cycles", async () => {
    const { client, call } = setup();
    call.mockResolvedValueOnce({ folders: [child] }).mockResolvedValueOnce({ folders: [child, { ...parent, parentId: "c" }] });
    server = await startServer(client);
    expect(JSON.parse((await server.callText("list_folders", { workspaceId })).text)[0].id).toBe("c");
    expect(await server.callText("list_folders", { workspaceId })).toMatchObject({ isError: true, text: expect.stringMatching(/cycle/) });
  });

  it.each(["same", 123, "", {}])("refuses invalid or repeated folder cursors %j", async (nextCursor) => {
    const toolCall = vi.fn(async () => ({ folders: [parent], nextCursor }));
    await expect(collectGateFolders({ toolCall }, workspaceId)).rejects.toThrow(/cursor/);
    expect(toolCall.mock.calls.length).toBeLessThanOrEqual(2);
  });

  it("reports scope, nextOffset and real dates, omitting fabricated epoch dates", async () => {
    const { client, call } = setup();
    call.mockResolvedValue({ notes: [{ ...child, parentId: "default", updatedAt: 1700000000, authorUserId: 44, contentVersion: "markdown_v3" }, parent] });
    server = await startServer(client);
    const result = await server.mcp.callTool({ name: "list_pages", arguments: { workspaceId, limit: 1 } });
    expect(result.structuredContent).toMatchObject({ scope: "folder", folderId: "default", nextOffset: 1,
      pages: [{ id: "c", contentVersion: "markdown_v3", createdAt: null, updatedAt: "2023-11-14T22:13:20.000Z" }] });
    expect((await client.listPages(workspaceId)).items[0].userId).toBe(44);
  });

  it("finds ranked v2 and v3 pages without fetching their contents", async () => {
    const { client, call } = setup();
    call.mockResolvedValue({ data: { notes: [
      { ...child, workspaceId, snippet: "Found", contentVersion: "v2" },
      { ...parent, workspaceId, snippet: null, contentVersion: "markdown_v3" },
    ] } });
    server = await startServer(client);
    const res = await server.mcp.callTool({ name: "search_pages", arguments: { workspaceId, folderId: "root", query: " Project ", limit: 2 } });
    expect(res.structuredContent).toMatchObject({ match: "text", limitReached: true,
      pages: [{ id: "c", snippet: "Found", contentVersion: "v2" }, { id: "p", contentVersion: "markdown_v3" }] });
    expect(call).toHaveBeenCalledExactlyOnceWith("searchWorkspaceNotes", { workspaceId, parentId: "root", query: "Project", limit: 2 });
  });

  it("lists workspace tags and pages by exact tag with local pagination", async () => {
    const { client, call } = setup();
    call.mockResolvedValueOnce({ tags: ["Design"] }).mockResolvedValueOnce({ data: { notes: [child, parent] } });
    server = await startServer(client);
    expect(JSON.parse((await server.callText("get_tags", { workspaceId })).text)).toEqual({ workspaceId, tags: ["Design"] });
    const res = await server.callText("search_pages", { workspaceId, match: "tag", query: "Design", limit: 1 });
    expect(JSON.parse(res.text)).toMatchObject({ total: 2, nextOffset: 1, pages: [{ id: "c" }] });
    expect(call).toHaveBeenLastCalledWith("listWorkspaceNotesByTag", { workspaceId, tag: "Design" });
  });

  it.each([
    { files: [child] }, { files: [parent, parent] }, { files: [{ ...parent, workspaceId: "different" }] },
    { files: [parent], workspaceId: "different" },
  ])("rejects inconsistent file listings before paging %j", async payload => {
    const { client, call } = setup();
    call.mockResolvedValueOnce(payload);
    server = await startServer(client, { tier: "all" });
    const res = await server.callText("list_folder_files", { workspaceId, limit: 1 });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/another folder|repeated ID|workspace/);
  });

  it("exposes page-tree files separately from attachments", async () => {
    const { client, call } = setup();
    call.mockResolvedValueOnce({ files: [{ ...child, parentId: "default", size: 0, mimeType: "application/pdf" }, parent] });
    server = await startServer(client, { tier: "all" });
    const res = await server.callText("list_folder_files", { workspaceId, limit: 1 });
    expect(JSON.parse(res.text)).toMatchObject({ total: 2, nextOffset: 1, files: [{ id: "c", filename: "Child", size: 0 }] });
    expect(call).toHaveBeenCalledExactlyOnceWith("listWorkspaceFiles", { workspaceId, parentId: "default" });
  });

  it.each([{ query: " " }, { offset: 1 }, { limit: 101 }, { limit: 1.5 }, { match: "tag", folderId: "a" }])(
    "rejects invalid or unsupported search arguments before calling Gate %j", async (args) => {
      const { client, call } = setup();
      server = await startServer(client);
      expect((await server.callText("search_pages", { workspaceId, query: "x", ...args })).isError).toBe(true);
      expect(call).not.toHaveBeenCalled();
    },
  );

  it("requires search hits to belong to the requested workspace, including when resolving an alias", async () => {
    const { client, call } = setup();
    const hit = { ...child, workspaceId: "other", contentVersion: "v2" };
    call.mockResolvedValue({ notes: [hit] });
    const args = { query: "Alpha", limit: 2, offset: 0 };
    await expect(client.searchPages(workspaceId, args)).rejects.toThrow(/different workspace/);
    expect((await client.searchPages("default", args)).pages).toMatchObject([{ workspaceId: "other" }]);
    call.mockResolvedValue({ notes: [hit, { ...hit, globalId: "two", workspaceId }] });
    await expect(client.searchPages("default", args)).rejects.toThrow(/different workspace/);
  });

  it("does not silently skip malformed upstream hits", async () => {
    const { client, call } = setup();
    call.mockResolvedValueOnce({ notes: [{ title: "sensitive fixture" }] });
    server = await startServer(client);
    const result = await server.callText("search_pages", { workspaceId, query: "x" });
    expect(result.isError).toBe(true);
    expect(result.text).not.toContain("sensitive fixture");
  });

  it("paginates sparse title matches by records scanned and stops after five batches", async () => {
    const { client } = setup("test");
    const records = Array.from({ length: 602 }, (_, i) => ({ globalId: String(i), title: i >= 600 ? "Alpha" : "Beta" }));
    const request = vi.fn(async (url: string) => {
      const { offset, limit } = JSON.parse(new URL(url, "https://notes.invalid").searchParams.get("range")!);
      return { total: records.length, items: records.slice(offset, offset + limit) };
    });
    Object.assign(client, { request });
    server = await startServer(client);
    const args = { workspaceId, query: "alpha", limit: 1 };
    expect(JSON.parse((await server.callText("search_pages", args)).text)).toEqual({ match: "title", pages: [], scanned: 500, nextOffset: 500 });
    expect(request).toHaveBeenCalledTimes(5);
    expect(JSON.parse((await server.callText("search_pages", { ...args, offset: 500 })).text))
      .toMatchObject({ pages: [{ id: "600" }], scanned: 101, nextOffset: 601 });
    expect((await server.callText("search_pages", { ...args, match: "text" })).isError).toBe(true);
  });
});
