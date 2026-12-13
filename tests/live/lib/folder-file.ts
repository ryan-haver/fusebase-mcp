import { createHash } from "node:crypto";
import type { Client } from "@modelcontextprotocol/client";
import { assert, assertEqual, callTool, skip } from "./harness.js";

/** Never pick the first file found. A positive test needs an exact sandbox file and digest. */
export async function verifyFolderFile(client: Client, workspaceId: string) {
  const fileId = process.env.FUSEBASE_TEST_FOLDER_FILE_ID?.trim();
  const expectedSha256 = process.env.FUSEBASE_TEST_FOLDER_FILE_SHA256?.trim().toLowerCase();
  if (!fileId && !expectedSha256) {
    skip("download_folder_file", "Provide FUSEBASE_TEST_FOLDER_FILE_ID and FUSEBASE_TEST_FOLDER_FILE_SHA256 for a dedicated QA file.");
    return;
  }
  if (!fileId || !expectedSha256 || !/^[\da-f]{64}$/.test(expectedSha256)) {
    throw new Error("An exact file ID and a 64-digit SHA-256 hex digest are required for the folder file test");
  }
  const folderId = process.env.FUSEBASE_TEST_FOLDER_ID?.trim() || "default";
  let offset = 0;
  for (;;) {
    const listing = await callTool(client, "list_folder_files", { workspaceId, folderId, offset, limit: 100 });
    assertEqual(listing.workspaceId, workspaceId, "file listing workspace");
    assertEqual(listing.parentId, folderId, "file listing folder");
    const item = listing.files.find(f => f.id === fileId);
    if (item) {
      assert(typeof item.size === "number" && item.size >= 0 && item.size <= 10 * 1024 * 1024, "known inline file size");
      const download = await callTool(client, "download_folder_file", { workspaceId, fileId, expectedSha256 });
      assert(download !== null && typeof download === "object", "folder file response");
      const base64 = "base64" in download ? download.base64 : "data" in download ? download.data : undefined;
      assert(typeof base64 === "string", "download includes original file bytes");
      const bytes = Buffer.from(base64, "base64");
      assertEqual(bytes.byteLength, item.size, "file length matches directory");
      assertEqual(createHash("sha256").update(bytes).digest("hex"), expectedSha256, "verified folder file bytes");
      return;
    }
    if (listing.nextOffset === null) throw new Error("Designated QA file missing from the selected workspace folder");
    assert(listing.nextOffset > offset && listing.nextOffset < listing.total, "file paging advances");
    offset = listing.nextOffset;
  }
}
