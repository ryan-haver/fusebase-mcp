import { redactDiagnosticUrl } from "./error-redaction.js";
import { readBoundedText } from "./response-body.js";
import { detail, rejectedResult } from "./upstream-reply.js";
import { FusebaseApiError } from "./write-safety.js";

/** Preserve HTTP status 200 on application errors. A rejected result must never trigger a second write. */
export function accepted<T>(value: T, status = 200, url = ""): T {
  const failure = rejectedResult(value);
  if (failure) {
    const reason = detail(failure);
    throw new FusebaseApiError(`FuseBase declined the operation. ${reason}`, status, url, reason);
  }
  return value;
}

export async function webResponse<T>(res: Response, asText: boolean): Promise<T> {
  const raw = await readBoundedText(res);
  if (asText) return raw as T;
  if (res.status === 204 || res.status === 205) return undefined as T;
  const type = res.headers.get("content-type")?.split(";")[0].trim().toLowerCase() ?? "";
  const json = type === "application/json" || type.endsWith("+json");
  if (!json && /^\s*<(?:!doctype|html|head|body|script|meta|title)\b/i.test(raw)) {
    throw new FusebaseApiError(
      `Fusebase API returned an HTML page instead of data (session expired or wrong endpoint?) — ${redactDiagnosticUrl(res.url)}`,
      res.status, res.url, raw.slice(0, 500),
    );
  }
  // Some endpoints label JSON scalars as HTML or use text/plain for object responses.
  if (json || type === "text/html" || /^\s*[[{]/.test(raw)) {
    let value: T;
    try { value = JSON.parse(raw); }
    catch {
      if (!json) return raw as T;
      throw new FusebaseApiError(
        `Fusebase API returned malformed JSON (${Buffer.byteLength(raw)} bytes, possibly truncated) — ${redactDiagnosticUrl(res.url)}`,
        res.status, res.url, raw.slice(0, 500),
      );
    }
    return accepted(value, res.status, res.url);
  }
  return raw as T;
}
