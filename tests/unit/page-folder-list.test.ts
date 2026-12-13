import { describe, expect, it, vi } from "vitest";
import { FusebaseClient } from "../../src/client.js";

describe("default folder after moving a Gate-created page", () => {
  it("filters stale folder membership before pagination and computes the matching total", async () => {
    const client = new FusebaseClient({ host: "folder-test.invalid", orgId: "test", cookie: "test", autoRefresh: false });
    const records = Array.from({ length: 102 }, (_, i) => ({ globalId: `p${i}`, parentId: i === 0 || i === 101 ? "default" : "moved-folder" }));
    const request = vi.fn(async (url: string) => {
      const params = new URL(url, "https://folder-test.invalid").searchParams;
      expect(params.get("rootId")).toBe("root");
      const range = JSON.parse(params.get("range")!);
      return { items: records.slice(range.offset, range.offset + range.limit), total: records.length };
    });
    Object.assign(client, { request });
    const result = await client.listPages("sandbox", { rootId: "default", offset: 1, limit: 1 });
    expect(result).toEqual({ items: [records[101]], total: 2 });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("preserves the workspace-wide root listing", async () => {
    const client = new FusebaseClient({ host: "folder-test.invalid", orgId: "test", cookie: "test", autoRefresh: false });
    const items = [{ globalId: "child", parentId: "folder" }];
    Object.assign(client, { request: vi.fn(async () => ({ items, total: 1 })) });
    expect(await client.listPages("sandbox", { rootId: "root" })).toEqual({ items, total: 1 });
  });
});

describe("web page listing integrity", () => {
  function fixture(response: unknown) {
    const client = new FusebaseClient({ host: "web-list.invalid", orgId: "o", cookie: "web", autoRefresh: false });
    const request = vi.fn(async () => response);
    Object.assign(client, { request });
    return { client, request };
  }

  it.each([
    { items: [], total: 12 },
    { items: [{ globalId: "x" }], total: 0 },
    { items: [{ globalId: "x" }], total: "1" },
    { items: [{ globalId: "x", workspaceId: "other" }], total: 1 },
    { items: [{ globalId: "x" }, { globalId: "y" }], total: 2 },
  ])("rejects invalid pages and inconsistent totals %j", async response => {
    await expect(fixture(response).client.listPages("workspace", { limit: 1 })).rejects.toThrow(/listing/);
  });

  it("allows an empty page when the offset is already beyond the end", async () => {
    const batch = { total: 5, items: [] };
    expect(await fixture(batch).client.listPages("workspace", { offset: 9 })).toEqual(batch);
  });

  it.each(["unsorted", "title"])("stops a %s scan when the web service ignores offsets", async mode => {
    const { client, request } = fixture({ items: [{ globalId: "same", parentId: "default" }], total: 400 });
    const reading = mode === "unsorted" ? client.listPages("workspace", { rootId: "default" })
      : client.searchPages("workspace", { offset: 0, limit: 10, query: "match", match: "title" });
    await expect(reading).rejects.toThrow(/repeated/);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("normalizes only valid decimal recent-note counts and preserves the requested scope", async () => {
    const notes = [{ globalId: "page", workspaceId: "ws" }];
    for (const count of ["29", 29]) {
      await expect(fixture({ notes, count }).client.getRecentPages("ws")).resolves.toEqual({ notes, count: 29 });
    }
    await expect(fixture({ notes: [], count: "0" }).client.getRecentPages("ws")).resolves.toEqual({ notes: [], count: 0 });
    await expect(fixture({ notes, count: "1" }).client.getRecentPages("other")).rejects.toThrow(/workspace/);
    for (const count of ["", " 2", "1.5", "-1", "2e5", "9007199254740993", "0", true, null]) {
      await expect(fixture({ notes, count }).client.getRecentPages("ws")).rejects.toThrow(/Invalid recent/);
    }
  });

  it("rejects a page for the wrong target and a web workspace for another organization", async () => {
    const page = { globalId: "other", workspaceId: "ws" };
    await expect(fixture(page).client.getPage("ws", "requested")).rejects.toThrow(/different page/);
    await expect(fixture(page).client.getPage("wrong", "other")).rejects.toThrow(/different workspace/);
    await expect(fixture([{ workspaceId: "ws", orgId: "elsewhere" }]).client.listWebWorkspaces()).rejects.toThrow(/organization/);
    await expect(fixture({ notes: [page], count: 1 }).client.getRecentPages("wrong")).rejects.toThrow(/workspace/);
  });
});
