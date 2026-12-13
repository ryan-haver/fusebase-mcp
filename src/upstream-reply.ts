/** Business outcomes can be encoded in a 2xx web response or in a successful MCP result. */
import { redactUpstreamDetail } from "./error-redaction.js";

export type JsonObject = Record<string, unknown>;

export function object(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function detail(error: unknown): string {
  for (let depth = 0; depth < 4 && object(error); depth++) {
    // Gate may encode a stale Markdown write in an MCP tool error without HTTP 409.
    // Keep only the known conflict signal. apiData can contain private page data.
    if (object(error.apiData) && error.apiData.errorCode === "markdown_note_revision_conflict") {
      return "markdown_note_revision_conflict";
    }
    const code = error.code ?? error.error_code;
    if (typeof error.message === "string" && error.message.trim()) {
      return redactUpstreamDetail(typeof code === "string" || typeof code === "number" ? `${code}: ${error.message}` : error.message);
    }
    if (error.error == null) return typeof code === "string" ? redactUpstreamDetail(code) : "unspecified upstream error";
    error = error.error;
  }
  return typeof error === "string" ? redactUpstreamDetail(error) : "unspecified upstream error";
}

function failure(value: unknown): value is JsonObject {
  if (!object(value)) return false;
  if (value.ok === false || value.success === false) return true;
  // A returned entity can itself have an error property. Recognize only an error envelope.
  return Boolean(value.error) && Object.keys(value).every(key =>
    ["error", "code", "error_code", "message", "status", "opId", "target", "schemaVersion"].includes(key));
}

export function rejectedResult(value: unknown) {
  if (failure(value)) return value;
  const nested = object(value) && ("ok" in value || "opId" in value) ? value.data : undefined;
  return failure(nested) ? nested : undefined;
}

/** Expose the server's wait guidance, never replay the request automatically. */
export function retryHint(headers: Headers, now = Date.now()) {
  const delay = headers.get("retry-after")?.trim();
  if (!delay) return "";
  if (/^\d{1,9}$/.test(delay)) return ` Retry after ${Number(delay)} seconds.`;
  if (!/^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d\d:\d\d:\d\d GMT$/.test(delay)) return "";
  const seconds = Math.ceil((Date.parse(delay) - now) / 1000);
  return seconds > 0 ? ` Retry after ${seconds} seconds.` : "";
}
