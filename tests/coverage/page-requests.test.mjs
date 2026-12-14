import { it, vi, beforeEach, afterEach } from "vitest";
import assert from "node:assert/strict";
import { FusebaseClient } from "../../src/client.js";
import { FusebaseApiError } from "../../src/write-safety.js";

const editor = vi.hoisted(() => ({ readContentViaWebSocket: vi.fn(), appendContentViaWebSocket: vi.fn() }));
vi.mock("../../src/yjs-ws-writer.js", () => editor);
vi.mock("../../src/runtime-data.js", async (load) => ({ ...(await load()), atomicWrite: vi.fn() }));
beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal("fetch", () => {
    throw Error("Unexpected call");
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

const w = "workspace";
const id = "page";
const page = { globalId: id, workspaceId: w, parentId: "default", title: "Title", md: "# Draft" };
const folder = { globalId: "dir", title: "QA", parentId: "default", workspaceId: w };
const gateResponses = {
  listWorkspaces: { workspaces: [{ id: w, orgId: "org", title: "Demo" }] },
  listWorkspaceNoteFolders: { folders: [folder] },
  listWorkspaceNotes: { notes: [page] },
  getWorkspaceNote: { note: page },
  createWorkspaceNote: { note: page },
  createWorkspaceNoteFolder: { folder },
  appendWorkspaceNoteContent: { note: page },
};
function fixture(cookie = "example", gate = true) {
  const toolCall = vi.fn(async (op) => {
    assert(Object.hasOwn(gateResponses, op));
    return { ok: true, data: gateResponses[op] };
  });
  const client = new FusebaseClient({
    host: "example.invalid",
    orgId: "org",
    cookie,
    autoRefresh: false,
    gateBridge: gate ? { hasGate: true, toolCall } : undefined,
  });
  const request = vi.fn();
  client.request = request;
  return { client, toolCall, request };
}
it("fails before starting a page operation without a usable route", async () => {
  const { client, toolCall, request } = fixture("", false);
  for (const [key, args] of [
    ["getPage", [w, id]],
    ["listWorkspaces", []],
    ["listFolders", [w]],
    ["listPages", [w]],
    ["createPage", [w, "Title"]],
    ["createFolder", [w, "Folder"]],
  ]) {
    await assert.rejects(client[key](...args), /No authentication configured/);
  }
  await assert.rejects(client.listWebWorkspaces(), /No web session/);
  await assert.rejects(client.searchPages(w, { match: "title", query: "Demo" }), /Title-only/);
  await assert.rejects(client.movePageAndResolve(w, id, { previewVersion: "demo" }), /requires a Gate/);
  await assert.rejects(client.getPageContent(w, id), /neither WebSocket/);
  assert.equal((await client.appendPageContent(w, id, { markdown: "Draft" })).success, false);
  assert.equal(request.mock.calls.length + toolCall.mock.calls.length, 0);
});
it("uses Gate when the web service is unavailable and rejects incoherent web listings", async () => {
  const { client, request, toolCall } = fixture();
  request.mockRejectedValue(Error("unavailable"));
  assert.equal((await client.listWorkspaces())[0].workspaceId, w);
  assert.equal((await client.listPages(w)).items[0].globalId, id);
  assert.equal((await client.listFolders(w))[0].name, "QA");
  assert.equal((await client.getPage(w, id)).globalId, id);
  request.mockResolvedValueOnce({ ...page, globalId: "wrong" });
  await assert.rejects(client.getPage(w, id), /different page/);
  assert.deepEqual(
    toolCall.mock.calls.map(([k]) => k),
    ["listWorkspaces", "listWorkspaceNotes", "listWorkspaceNoteFolders", "getWorkspaceNote"],
  );
  const other = fixture("session", false);
  other.request.mockRejectedValue(Error("service down"));
  await assert.rejects(other.client.listFolders(w), /service down/);
  toolCall.mockRejectedValueOnce(Error("no list"));
  await assert.rejects(client.listFolders(w), /no list/);
});
it("uses a folder filter before returning matching titles", async () => {
  const { client, request } = fixture("web", false);
  const items = [{ ...page, globalId: "hidden", parentId: "elsewhere" }, page];
  request.mockResolvedValueOnce({ items, total: 2 });
  const result = await client.searchPages(w, { query: "title", folderId: "default", offset: 0, limit: 5 });
  assert.deepEqual(
    result.pages.map((p) => p.id),
    [id],
  );
  assert.equal(result.scanned, 2);
  assert.equal(result.nextOffset, null);
});
it("retries rejected page creation once and leaves ambiguous responses alone", async () => {
  const { client, request, toolCall } = fixture();
  request.mockRejectedValue(new FusebaseApiError("not supported", 404, "", ""));
  assert.equal((await client.createPage(w, "Title", "")).globalId, id);
  assert.equal((await client.createFolder(w, "QA", "dir")).globalId, "dir");
  assert.deepEqual(toolCall.mock.calls, [
    ["createWorkspaceNote", { workspaceId: w, body: { title: "Title", parentId: "default" } }],
    ["createWorkspaceNoteFolder", { workspaceId: w, body: { title: "QA", parentId: "dir" } }],
  ]);
  request.mockRejectedValue(Error("unknown outcome"));
  for (const method of ["createPage", "createFolder"]) await assert.rejects(client[method](w, "QA"), /unknown outcome/);
  assert.equal(toolCall.mock.calls.length, 2);
  const gate = fixture("");
  gate.toolCall.mockResolvedValueOnce({ data: { folder: {} } });
  await assert.rejects(gate.client.createFolder(w, "QA"), /no folder id/);
});
it("keeps page rename and move targets distinct, including a failed read-back", async () => {
  const { client, request } = fixture("web", false);
  request.mockResolvedValue({ id: "operation" });
  await client.upsertPage(w, id, { title: "New" });
  await client.movePage(w, id);
  await client.movePage(w, id, { targetWorkspaceId: "other", parentId: "dir" });
  await client.movePage(w, id, { folderId: "dir" });
  const path = "/v2/api/workspaces/workspace/notes/page/";
  assert.deepEqual(
    request.mock.calls.map(([url, opts]) => [url, opts.method, JSON.parse(opts.body)]),
    [
      [path + "upsert", "POST", { note: { title: "New" } }],
      [path + "move", "POST", { workspaceId: w, parentId: "default" }],
      [path + "move", "POST", { workspaceId: "other", parentId: "dir" }],
      [path + "move", "POST", { workspaceId: w, parentId: "dir" }],
    ],
  );
  client.getPage = vi.fn().mockResolvedValueOnce(page).mockRejectedValueOnce(Error("unavailable"));
  client.listPages = vi.fn().mockRejectedValueOnce(Error("timeout"));
  await assert.rejects(
    client.movePageAndResolve(w, id, { targetWorkspaceId: "other" }, { attempts: 1, delayMs: 0 }),
    /wasn't found/,
  );
  assert.equal(request.mock.calls.length, 5);
});

it("waits for the move and refuses to guess between two new pages with the same title", async () => {
  vi.useFakeTimers();
  try {
    const { client } = fixture();
    client.getPage = vi.fn(async () => page);
    client.movePage = vi.fn(async () => ({}));
    const createdAt = Math.floor(Date.now() / 1000);
    client.listPages = vi.fn(async () => ({
      items: [
        { title: page.title, globalId: "no-date" },
        { title: page.title, globalId: "a", createdAt },
        { title: page.title, globalId: "b", createdAt },
      ],
    }));
    const check = assert.rejects(client.movePageAndResolve(w, id, { folderId: "new" }), /Multiple destination pages/);
    await vi.advanceTimersByTimeAsync(999);
    assert.equal(client.listPages.mock.calls.length, 0);
    await vi.advanceTimersByTimeAsync(1);
    await check;
    assert.equal(client.movePage.mock.calls.length, 1);
    assert.equal(client.listPages.mock.calls.length, 1);
  } finally {
    vi.useRealTimers();
  }
});

it("retries an unsent Markdown append only and never retries an uncertain update", async () => {
  const { client, toolCall } = fixture();
  const append = (content) => client.appendPageContent(w, id, content);
  await assert.rejects(append({ preparedGate: {} }), /token-only/);
  await assert.rejects(append({ blocks: [], markdown: "Text" }), /only one/);
  assert.equal((await append({ blocks: [] })).success, false);
  assert.equal((await append({ markdown: " " })).success, false);
  editor.appendContentViaWebSocket
    .mockResolvedValueOnce({ success: true })
    .mockResolvedValueOnce({ success: false, error: "Timeout" })
    .mockResolvedValueOnce({ success: false, error: "WebSocket upgrade failed" });
  const arg = { markdown: "Text" };
  assert.equal((await append(arg)).success, true);
  assert.equal((await append(arg)).success, false);
  assert.equal(toolCall.mock.calls.length, 0);
  assert.equal((await append(arg)).success, true);
  assert.equal(toolCall.mock.calls.length, 1);
  assert.equal(toolCall.mock.calls[0][0], "appendWorkspaceNoteContent");
  editor.readContentViaWebSocket
    .mockRejectedValueOnce(Error("unavailable"))
    .mockResolvedValueOnce({ success: true })
    .mockResolvedValueOnce({ success: false, stale: true, error: "stale" });
  assert.equal(await client.getPageContent(w, id), "# Draft");
  assert.equal(await client.getPageContent(w, id), "");
  await assert.rejects(client.readPageDocument(w, id), /stale/);
  assert.equal(toolCall.mock.calls.length, 2);
});
