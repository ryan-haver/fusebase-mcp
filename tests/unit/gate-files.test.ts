import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { fakeClient, startServer } from "./helpers/server.js";

const file = {
  fileName: "report.txt", size: 4, mimeType: "text/plain",
  url: "https://download.example.invalid/files/report?token=temporary-private",
  expiresAt: 4_102_444_800,
};

let session: Awaited<ReturnType<typeof startServer>>;
afterEach(async () => {
  vi.unstubAllGlobals();
  await session?.close();
});

async function start(value: unknown) {
  const toolCall = vi.fn(async (_op: string, _args: Record<string, unknown>) => ({ data: value }));
  session = await startServer(fakeClient({ gateBridge: { hasGate: true, toolCall } }), { tier: "all" });
  return toolCall;
}

it("downloads folder files inline and never returns the short-lived URL", async () => {
  const toolCall = await start(file);
  const fetch = vi.fn(async (_url: URL, _init: RequestInit) => new Response("work"));
  vi.stubGlobal("fetch", fetch);
  const response = await session.mcp.callTool({ name: "download_folder_file", arguments: { workspaceId: "ws", fileId: "f" } });
  expect(response.isError).not.toBe(true);
  expect(response.structuredContent).toMatchObject({ size: 4, filename: "report.txt" });
  expect(JSON.stringify(response)).not.toContain("temporary-private");
  expect(JSON.stringify(response)).toContain(Buffer.from("work").toString("base64"));
  expect(toolCall).toHaveBeenCalledWith("getWorkspaceFileLink", { orgId: "unit-org", workspaceId: "ws", fileId: "f" }, "gate", { applyDefaults: false });
  expect(fetch.mock.calls[0][0].href).toBe(file.url);
  expect(fetch.mock.calls[0][1].headers).toBeUndefined();
  expect(fetch.mock.calls[0][1]).toMatchObject({ redirect: "error", credentials: "omit" });
});

it.each([{ expiresAt: 1 }, { size: 20_000_000 }, { fileName: "" }, { orgId: "other" }, { workspaceId: "other" }, { fileId: "other" }])("skips invalid file metadata %j", async change => {
  await start({ ...file, ...change });
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const result = await session.callText("download_folder_file", { workspaceId: "ws", fileId: "f" });
  expect(result.isError).toBe(true);
  expect(result.text).not.toContain("temporary-private");
  expect(fetch).not.toHaveBeenCalled();
});

it("verifies standalone file bytes and discards same-size substitutions", async () => {
  await start({ ...file, orgId: "unit-org", workspaceId: "ws", fileId: "f" });
  const expectedSha256 = createHash("sha256").update("work").digest("hex");
  const fetch = vi.fn().mockResolvedValueOnce(new Response("work")).mockResolvedValueOnce(new Response("w0rk"));
  vi.stubGlobal("fetch", fetch);
  const args = { workspaceId: "ws", fileId: "f", expectedSha256: expectedSha256.toUpperCase() };
  const verified = await session.mcp.callTool({ name: "download_folder_file", arguments: args });
  expect(verified.isError).not.toBe(true);
  expect(verified.structuredContent).toMatchObject({ sha256: expectedSha256, size: 4 });
  const rejected = await session.callText("download_folder_file", args);
  expect(rejected.isError).toBe(true);
  expect(rejected.text).toContain("SHA-256 mismatch");
  expect(rejected.text).not.toContain(Buffer.from("w0rk").toString("base64"));
  expect(rejected.text).not.toContain("temporary-private");
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("checks the reported size before returning file content", async () => {
  await start(file);
  vi.stubGlobal("fetch", vi.fn(async () => new Response("not the right size")));
  const result = await session.callText("download_folder_file", { workspaceId: "ws", fileId: "f" });
  expect(result.isError).toBe(true);
  expect(result.text).toContain("size");
  expect(result.text).not.toContain("temporary-private");
});

it("uses the precise Gate contract for each favorite state and tag", async () => {
  const toolCall = await start({ success: true });
  for (const favorite of [true, false]) {
    const result = await session.callText("set_page_favorite", { workspaceId: "ws", pageId: "n", favorite });
    expect(result.isError).toBe(false);
    expect(toolCall).toHaveBeenLastCalledWith(favorite ? "addWorkspaceNoteFavorite" : "removeWorkspaceNoteFavorite",
      { orgId: "unit-org", workspaceId: "ws", noteId: "n" }, "gate", { applyDefaults: false });
  }
  expect((await session.callText("create_workspace_tag", { workspaceId: "ws", tag: "  todo " })).isError).toBe(false);
  expect(toolCall).toHaveBeenLastCalledWith("createWorkspaceTag", {
    orgId: "unit-org", workspaceId: "ws", body: { tag: "todo" },
  }, "gate", { applyDefaults: false });
  expect((await session.callText("create_workspace_tag", { workspaceId: "ws", tag: "   " })).isError).toBe(true);
  expect(toolCall).toHaveBeenCalledTimes(3);
});
