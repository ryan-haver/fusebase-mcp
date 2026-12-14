import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FusebaseGateBridge } from "../../src/gate-bridge.js";
import { fakeClient, startServer } from "./helpers/server.js";

const name = "attach_gate_file";
const target = { workspaceId: "w", pageId: "p" };
const upload = { filename: "readme.txt", mime: "text/plain", content: "YWJjZGVm", confirmPublic: true };
const classic = "addWorkspaceNoteAttachment";
const v3 = "addWorkspaceMarkdownNoteAttachment";
const catalog = [classic, v3, "getWorkspaceNote", "getWorkspaceMarkdownNote", "startMultipartFileUpload", "completeMultipartFileUpload"];
const plan = {
  uploadId: "upload", tempStoredfileName: "temp", method: "PUT", headers: {}, partSize: 3,
  uploadUrl: "https://files.invalid/start", partsUrls: ["https://files.invalid/1?signature=private", "https://files.invalid/2?signature=private"],
};
const committed = { storedFileCreated: true, committed: true, storedFileUUID: "stored", size: 6, partCount: 2 };
const attached = {
  attachment: { globalId: "attachment", storedFileUUID: "stored", displayName: "readme.txt", type: "file", size: 6, inList: true },
};
const source = { ...attached, url: "/attachment", markdown: "[File](/attachment)", note: { globalId: "p", revision: 4, markdown: "full body" } };
const bridge = new FusebaseGateBridge({ gateToken: "test", useEnvironment: false });
const gate = vi.spyOn(bridge, "toolCall");
const listing = vi.spyOn(bridge, "toolsList");
const transfer = vi.fn<typeof fetch>();
let server: Awaited<ReturnType<typeof startServer>>;

function read(args: Record<string, unknown>) {
  return server.mcp.callTool({ name, arguments: { ...target, ...args } });
}

beforeEach(async () => {
  server = await startServer(fakeClient({ gateBridge: bridge }), { tier: "all" });
  await server.mcp.listTools();
  vi.stubGlobal("fetch", transfer);
  transfer.mockReset().mockImplementation(async () => new Response("", { headers: { ETag: '"part"' } }));
  listing.mockReset().mockResolvedValue(catalog.map(name => ({ name })));
  gate.mockReset().mockImplementation(async op => {
    switch (op) {
      case "getWorkspaceNote": return { note: { globalId: "p", md: "" } };
      case "getWorkspaceMarkdownNote": return { note: source.note };
      case "startMultipartFileUpload": return { data: plan };
      case "completeMultipartFileUpload": return committed;
      case classic: return { data: attached };
      case v3: return source;
      default: throw new Error("Unexpected Gate request");
    }
  });
});
afterEach(async () => {
  await server.close();
  vi.unstubAllGlobals();
});

describe("Gate page attachments", () => {
  it("does not attach or retry after an uncertain multipart completion", async () => {
    gate.mockResolvedValueOnce({ note: { globalId: "p", md: "" } })
      .mockResolvedValueOnce(plan).mockRejectedValueOnce(Error("temporary transfer detail"));
    const result = await read({ upload });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toMatch(/completion unconfirmed/);
    expect(JSON.stringify(result)).not.toMatch(/temporary transfer detail|private/);
    expect(transfer).toHaveBeenCalledTimes(2);
    expect(gate.mock.calls.map(([op]) => op)).toEqual(["getWorkspaceNote", "startMultipartFileUpload", "completeMultipartFileUpload"]);
  });

  it("requires a matching stored file and page revision even on a nominal success", async () => {
    gate.mockResolvedValueOnce(attached);
    const file = await read({storedFileUUID:"different"});
    expect(file.isError).toBe(true);
    expect(file.structuredContent).toMatchObject({success:false,storedFileUUID:"different"});
    gate.mockResolvedValueOnce({...source,note:{...source.note,globalId:"wrong-page"}});
    const page = await read({storedFileUUID:"stored",contentVersion:"markdown_v3"});
    expect(page.isError).toBe(true);
    expect(JSON.stringify(page)).toContain("expected note revision");
    expect(transfer).not.toHaveBeenCalled();
  });

  it("preserves transfer status when cancelling an error body fails and stops on an invalid plan", async () => {
    const targetNote = { note: { globalId: "p", md: "" } };
    gate.mockResolvedValueOnce(targetNote).mockResolvedValueOnce({}).mockResolvedValueOnce(targetNote).mockResolvedValueOnce(plan);
    expect(JSON.stringify(await read({upload}))).toContain("Invalid Gate file upload plan");
    const cancel = vi.fn().mockRejectedValue(Error("already closed"));
    transfer.mockResolvedValueOnce({ok:false, status:503, body:{cancel}} as unknown as Response);
    expect(JSON.stringify(await read({upload}))).toContain("HTTP 503");
    expect(cancel).toHaveBeenCalledOnce();
    expect(transfer).toHaveBeenCalledOnce();
    expect(gate.mock.calls.map(([op]) => op)).not.toContain("completeMultipartFileUpload");
  });
  it("attaches an existing file in a single request and never uploads it again", async () => {
    const res = await read({ storedFileUUID: "stored" });
    expect(res.structuredContent).toMatchObject({ ...target, success: true, attachmentId: "attachment", storedFileUUID: "stored" });
    expect(gate).toHaveBeenCalledExactlyOnceWith(classic, {
      orgId: "unit-org", workspaceId: "w", noteId: "p", body: { storedFileUUID: "stored" },
    }, "gate", { applyDefaults: false });
    expect(transfer).not.toHaveBeenCalled();
    expect(listing).not.toHaveBeenCalled();
  });

  it("validates the source and explicit public consent before making calls", async () => {
    for (const input of [
      {}, { upload, storedFileUUID: "stored" }, { storedFileUUID: "stored", alt: "v2" },
      { upload: { ...upload, content: "?!" } }, { upload: { ...upload, confirmPublic: false } },
      { upload: { ...upload, filename: "../file" } }, { upload: { ...upload, confirmPublic: undefined } },
    ]) expect((await read(input)).isError).toBe(true);
    expect(listing).not.toHaveBeenCalled();
    expect(gate).not.toHaveBeenCalled();
    expect(transfer).not.toHaveBeenCalled();
  });

  it("checks permissions and target identity before sending new public file bytes", async () => {
    listing.mockResolvedValueOnce(catalog.filter(op => op !== v3).map(name => ({ name })));
    expect((await read({ upload, contentVersion: "markdown_v3" })).isError).toBe(true);
    expect(gate).not.toHaveBeenCalled();
    gate.mockResolvedValueOnce({ note: { globalId: "other", md: "..." } });
    expect((await read({ upload })).isError).toBe(true);
    expect(gate).toHaveBeenCalledOnce();
    expect(transfer).not.toHaveBeenCalled();
  });

  it("sends bytes in order, accepts only the expected headers and strips ETag quotes", async () => {
    transfer.mockResolvedValueOnce(new Response("", { headers: { ETag: '"first"' } }));
    const result = await read({ upload });
    expect(result.structuredContent).toMatchObject({
      ...target, attachmentId: "attachment", storedFileUUID: "stored", size: 6, uploadedPublicly: true,
      sha256: "bef57ec7f53a6d40beb640a780a639c83bc29ac8a9816f1fc6c5c6dcd93c4721",
    });
    expect(JSON.stringify(result)).not.toMatch(/private|uploadId|readUrl|partsUrls|tempStored/);
    expect(gate.mock.calls.map(([op]) => op)).toEqual(["getWorkspaceNote", "startMultipartFileUpload", "completeMultipartFileUpload", classic]);
    expect(transfer.mock.calls.map(([url, init]) => [String(url), Buffer.from(init?.body as Uint8Array).toString()]))
      .toEqual([[plan.partsUrls[0], "abc"], [plan.partsUrls[1], "def"]]);
    for (const [, init] of transfer.mock.calls) {
      expect(init).toMatchObject({ credentials: "omit", method: "PUT", redirect: "error", headers: {} });
    }
    expect(gate.mock.calls[2][1]).toEqual({ orgId: "unit-org", uploadId: "upload", body: {
      tempStoredfileName: "temp", parts: [{ partNumber: 1, etag: "first" }, { partNumber: 2, etag: "part" }],
      contentType: "text/plain", saveStoredFile: true,
    } });
  });

  it("accepts a one-part plan and reports v3 revision and snippet without the page body", async () => {
    gate.mockResolvedValueOnce({ note: source.note }).mockResolvedValueOnce({
      ...plan, partSize: 16, partsUrls: [], headers: { "content-type": "text/plain" },
    }).mockResolvedValueOnce({ ...committed, partCount: 1 });
    const result = await read({ upload, contentVersion: "markdown_v3", alt: "File" });
    expect(result.structuredContent).toMatchObject({ revision: 4, url: source.url, markdown: source.markdown, success: true });
    expect(JSON.stringify(result)).not.toContain("full body");
    expect(gate.mock.calls[3][0]).toBe(v3);
    expect(gate.mock.calls[3][1]?.body).toEqual({ storedFileUUID: "stored", alt: "File" });
    expect(transfer).toHaveBeenCalledOnce();
    expect(transfer.mock.calls[0][1]?.headers).toEqual({ "content-type": "text/plain" });
  });

  it("validates the entire upload plan before transmitting any part", async () => {
    for (const bad of [
      { ...plan, partsUrls: [plan.partsUrls[0]] }, { ...plan, partsUrls: [plan.partsUrls[0], "http://files.invalid/2"] },
      { ...plan, headers: { unexpected: "secret" } }, { ...plan, partsUrls: [plan.partsUrls[0], plan.partsUrls[0]] },
    ]) {
      gate.mockResolvedValueOnce({ note: { globalId: "p", md: "" } }).mockResolvedValueOnce(bad);
      expect((await read({ upload })).isError).toBe(true);
    }
    expect(transfer).not.toHaveBeenCalled();
  });

  it("stops on a missing ETag or failed transfer, with no signed URLs in diagnostics", async () => {
    transfer.mockResolvedValueOnce(new Response("")).mockRejectedValueOnce(new Error("Error " + plan.partsUrls[0]));
    for (let i = 0; i < 2; i++) {
      const result = await read({ upload });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).not.toMatch(/files\.invalid|private/);
    }
    expect(gate.mock.calls.map(([op]) => op)).not.toContain("completeMultipartFileUpload");
  });

  it("checks completion before attempting a page edit", async () => {
    gate.mockResolvedValueOnce({ note: { globalId: "p", md: "" } }).mockResolvedValueOnce(plan)
      .mockResolvedValueOnce({ ...committed, size: 1234 });
    expect((await read({ upload })).isError).toBe(true);
    expect(gate).toHaveBeenCalledTimes(3);
  });

  it("returns a recovery ID for a confirmed public upload and unconfirmed page edit", async () => {
    gate.mockResolvedValueOnce({ note: { globalId: "p", md: "" } }).mockResolvedValueOnce(plan)
      .mockResolvedValueOnce(committed).mockRejectedValueOnce(new Error("timed out"));
    const result = await read({ upload });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      ...target, success: false, storedFileUUID: "stored", uploadedPublicly: true,
      recovery: expect.stringContaining("reuse storedFileUUID"),
    });
    expect(gate).toHaveBeenCalledTimes(4);
  });
});
