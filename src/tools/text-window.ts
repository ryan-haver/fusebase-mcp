import { z } from "zod";
import { pageContentHash } from "../content-hash.js";

export const windowFields = {
  maxLength: z.number().int().positive().optional().describe("Maximum Unicode characters to return. Omit for the full text."),
  offset: z.number().int().nonnegative().default(0).describe("Character offset from the preceding nextOffset"),
  contentHash: z.string().regex(/^[0-9a-f]{64}$/).optional().describe("Hash from the previous chunk to detect changes"),
};

export type TextWindow = { offset: number; maxLength?: number; contentHash?: string };

/** Count Unicode code points without allocating an array of every character on a long page. */
export function pageWindow(text: string, offset: number, maxLength?: number, expectedHash?: string) {
  const contentHash = pageContentHash(text);
  if (expectedHash && expectedHash !== contentHash) {
    throw new Error("Content changed since the last chunk. Restart at offset 0 without contentHash, using the same format.");
  }
  let totalLength = 0;
  let start = 0;
  let end = 0;
  for (const point of text) {
    if (totalLength < offset) start += point.length;
    if (maxLength === undefined || totalLength - offset < maxLength) end += point.length;
    totalLength++;
  }
  if (offset > totalLength) throw new Error(`Offset exceeds content length (${totalLength}). Start at 0 or use the last nextOffset.`);
  const nextOffset = maxLength !== undefined && offset + maxLength < totalLength ? offset + maxLength : null;
  return { text: text.slice(start, end), totalLength, offset, nextOffset, contentHash };
}

export function textWindow(
  source: string,
  { offset, maxLength, contentHash }: TextWindow,
  details: Record<string, unknown>,
) {
  const { text, ...paging } = pageWindow(source, offset, maxLength, contentHash);
  const metadata = { ...details, ...paging };
  // Only the first block belongs to the document. Preserve exact text for parsing and concatenation.
  const content = [{ type: "text" as const, text }];
  if (details.revision !== undefined || maxLength !== undefined || offset || contentHash) {
    content.push({ type: "text", text: JSON.stringify(metadata) });
  }
  return { content, structuredContent: metadata };
}
