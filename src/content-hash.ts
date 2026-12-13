import { createHash } from "node:crypto";

/** Hash the exact UTF-8 representation returned to the reader, before pagination. */
export function pageContentHash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}
