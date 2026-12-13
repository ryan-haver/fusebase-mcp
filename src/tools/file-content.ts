import type { receiveAttachment } from "../attachments.js";
import { jsonResult } from "./helpers.js";

/** Avoid duplicating binary content in structured results. */
export function fileContent(filename: string, result: Awaited<ReturnType<typeof receiveAttachment>>, toFile?: string) {
  const metadata = { filename, mime: result.mime, size: result.size, sha256: result.sha256 };
  if (toFile) return jsonResult({ success: true, savedPath: toFile, ...metadata });
  if (["image/png", "image/jpeg", "image/gif", "image/webp"].includes(result.mime)) {
    const receipt = jsonResult({ success: true, ...metadata });
    return {
      structuredContent: receipt.structuredContent,
      content: [{ type: "image" as const, data: result.base64, mimeType: result.mime }, ...receipt.content],
    };
  }
  return { content: [{ type: "text" as const, text: JSON.stringify({ ...metadata, base64: result.base64 }) }], structuredContent: metadata };
}
