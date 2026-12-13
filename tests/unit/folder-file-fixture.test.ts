import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Client } from "@modelcontextprotocol/client";
import { verifyFolderFile } from "../live/lib/folder-file.js";

const bytes = Buffer.from("QA fixture");
const digest = createHash("sha256").update(bytes).digest("hex");
const page = { workspaceId: "qa", parentId: "default", total: 2 };
const entry = { id: "chosen", size: bytes.length };
const json = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }] });
const request = vi.fn<Client["callTool"]>();
const client = { callTool: request } as unknown as Client;

beforeEach(() => {
  vi.stubEnv("FUSEBASE_TEST_FOLDER_ID", "");
  vi.stubEnv("FUSEBASE_TEST_FOLDER_FILE_ID", "chosen");
  vi.stubEnv("FUSEBASE_TEST_FOLDER_FILE_SHA256", digest);
});
afterEach(() => { request.mockReset(); vi.unstubAllEnvs(); });

it.each([true, false])("checks the exact file on a later page, including inline image data %j", async image => {
  const base64 = bytes.toString("base64");
  request.mockResolvedValueOnce(json({ ...page, nextOffset: 1, files: [{ id: "other" }] }))
    .mockResolvedValueOnce(json({ ...page, nextOffset: null, files: [entry] }))
    .mockResolvedValueOnce(image ? { content: [{ type: "image", data: base64, mimeType: "image/png" }] } : json({ base64 }));
  await verifyFolderFile(client, "qa");
  expect(request).toHaveBeenCalledTimes(3);
  expect(request.mock.calls[2][0]).toEqual({
    name: "download_folder_file", arguments: { workspaceId: "qa", fileId: "chosen", expectedSha256: digest },
  });
});

it("never guesses another file or requests bytes without a digest", async () => {
  vi.stubEnv("FUSEBASE_TEST_FOLDER_FILE_SHA256", "");
  await expect(verifyFolderFile(client, "qa")).rejects.toThrow("SHA-256");
  expect(request).not.toHaveBeenCalled();
  vi.stubEnv("FUSEBASE_TEST_FOLDER_FILE_SHA256", digest);
  request.mockResolvedValueOnce(json({ ...page, nextOffset: null, files: [{ id: "other" }] }));
  await expect(verifyFolderFile(client, "qa")).rejects.toThrow("missing");
  expect(request).toHaveBeenCalledTimes(1);
});

it("checks the bytes independently of the download's own digest", async () => {
  request.mockResolvedValueOnce(json({ ...page, nextOffset: null, files: [entry] }))
    .mockResolvedValueOnce(json({ base64: Buffer.alloc(bytes.length).toString("base64"), sha256: digest }));
  await expect(verifyFolderFile(client, "qa")).rejects.toThrow("verified folder file bytes");
});
