import type { Client } from "@modelcontextprotocol/client";
import { createHash } from "node:crypto";
import type { FusebaseClient } from "../../../src/client.js";
import { assert, assertObject, assertString, callTool, verifyWrite } from "./harness.js";

/** Reuse a verified, synthetic private attachment. Never create a public multipart upload. */
export async function privateAttachment(
  mcp: Client, client: Pick<FusebaseClient, "getAttachments">, workspaceId: string, source: string, marker: string,
) {
  const filename = marker + ".txt";
  const bytes = Buffer.from(marker + "\n");
  const content = bytes.toString("base64");
  const expectedSha256 = createHash("sha256").update(bytes).digest("hex");
  const upload = await callTool(mcp, "upload_file", { workspaceId, pageId: source, filename, mime: "text/plain", content });
  assertObject(upload, "private upload");
  const attachmentId = upload.attachmentId;
  assertString(attachmentId, "private attachment ID");
  const verifyAttachment = async (pageId: string, expectedId?: string) => {
    const attachments = await callTool(mcp, "get_page_attachments", { workspaceId, pageId });
    const listed = attachments.find(item => item.name === filename && (!expectedId || item.id === expectedId));
    assert(!!listed, "attachment is listed on the expected page");
    const file = await callTool(mcp, "download_attachment", { workspaceId, attachmentId: listed.id, filename, saveToDisk: false, expectedSha256 });
    assertObject(file, "private downloaded file");
    assert(file.base64 === content && file.sha256 === expectedSha256, "downloaded bytes and SHA-256 match the marker");
  };
  let storedFileUUID: string | undefined;
  await verifyWrite("upload_file", "file round-trips with the expected checksum", async () => {
    await verifyAttachment(source, attachmentId);
    const stored = (await client.getAttachments(workspaceId, source)).find(file => file.globalId === attachmentId && file.displayName === filename);
    assertString(stored?.storedFileUUID, "owned stored file reference");
    storedFileUUID = stored.storedFileUUID;
  });
  assertString(storedFileUUID, "verified stored file reference");
  return { storedFileUUID, verifyAttachment, size: bytes.length };
}
