/** Streamable HTTP client for Gate and Dashboards. One negotiated channel per target. */
import { Client, ProtocolError, ProtocolErrorCode, SdkError, SdkErrorCode, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { setTimeout as delay } from "node:timers/promises";
import { isReadOperation } from "./tool-effects.js";
import { redactDiagnosticUrl, redactUpstreamDetail } from "./error-redaction.js";
import { checkCancelled, reportProgress, requestSignal, requestTimeout, sharedOperation } from "./request-context.js";
import { envFlag } from "./config.js";
import { mcp } from "./mcp-version.js";
import { version } from "./version.js";
import { object, detail, rejectedResult, retryHint, type JsonObject } from "./upstream-reply.js";

export type Gateway = "gate" | "dashboards";

type ReplyId = number | string | undefined;

const transientCodes = new Set(["EAI_AGAIN", "ECONNRESET", "EPIPE", "ETIMEDOUT", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT"]);

/** Inspect the actual outgoing method and gateway. A name prefix cannot prove a read. */
function retryableRead(method: string, params: JsonObject | undefined, target: Gateway) {
  if (method === "server/discover") return true;
  if (method !== "tools/call" || !params) return false;
  if (typeof params.name === "string" && ["whoami", "tools_list", "tools_describe", "prompts_search"].includes(params.name)) return true;
  if (params.name !== "tool_call" || !object(params.arguments)) return false;
  const { opId } = params.arguments;
  if (target === "gate" && (opId === "listPermissionCatalog" || opId === "resolveOperationPermissions")) return true;
  if (target === "dashboards" && (opId === "getAllDatabases" || opId === "getDashboards")) return true;
  return isReadOperation("fusebase_direct_tool_call", { opId, target });
}

const MISSING_SESSION = /missing session|session not found|no valid session|invalid session|session (?:id )?(?:has )?expired|mcp-session-id header is required/i;

export function parseSseMessages(text: string): unknown[] {
  const messages: unknown[] = [];
  for (const event of text.replace(/\r\n?/g, "\n").split(/\n{2,}/)) {
    const data = event.split("\n")
      .filter(line => line.startsWith("data:"))
      .map(line => line.slice(5).replace(/^ /, ""));
    if (!data.length) continue;
    try {
      const value: unknown = JSON.parse(data.join("\n"));
      if (Array.isArray(value)) messages.push(...value);
      else messages.push(value);
    } catch { /* SSE comments and keep-alives may contain non-JSON data. */ }
  }
  return messages;
}

function matchingResponse(entries: unknown[], id: ReplyId): JsonObject | undefined {
  return entries.filter(object).find(entry => entry.jsonrpc === "2.0" &&
    ((entry.id === id && id !== undefined) || (entry.id == null && "error" in entry)) &&
    ("result" in entry) !== ("error" in entry));
}

/** A gateway may leave SSE open for subsequent events. Stop reading as soon as our reply is complete. */
async function readReply(res: Response, id: ReplyId, maxBytes: number) {
  const reader = res.body?.getReader();
  if (!reader) return { text: "" };
  let bytes = 0;
  let text = "";
  let skipLF = false;
  const decoder = new TextDecoder();
  const sse = Boolean(res.headers.get("content-type")?.toLowerCase().includes("text/event-stream"));
  try {
    for (;;) {
      const { value, done } = await reader.read();
      bytes += value?.byteLength ?? 0;
      if (bytes > maxBytes) throw new Error(`Upstream MCP response exceeded ${maxBytes} bytes. Narrow the request or increase GATE_MCP_MAX_RESPONSE_BYTES.`);
      let chunk = decoder.decode(value, { stream: !done });
      if (sse && chunk) {
        if (skipLF && chunk.startsWith("\n")) chunk = chunk.slice(1);
        skipLF = chunk.endsWith("\r");
        chunk = chunk.replace(/\r\n?/g, "\n");
      }
      let searchFrom = Math.max(0, text.length - 1);
      text += chunk;
      if (sse) {
        for (;;) {
          const end = text.indexOf("\n\n", searchFrom);
          if (end < 0) break;
          const data = matchingResponse(parseSseMessages(text.slice(0, end)), id);
          if (data) return { data, text: "" };
          text = text.slice(end + 2);
          searchFrom = 0;
        }
      }
      if (done) break;
    }
  } finally {
    // Cancellation can wait for another upstream frame. Do not block a completed RPC on it.
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  if (!text.trim()) return { text: "" };
  try {
    const json: unknown = JSON.parse(text);
    return { data: matchingResponse(Array.isArray(json) ? json : [json], id), text };
  } catch {
    return { data: matchingResponse(parseSseMessages(text), id), text };
  }
}

/** The gateways wrap operation results as JSON. A successful RPC can still contain an API error. */
export function toolPayload(result: JsonObject, operation: string, acceptJsonValue = false): unknown {
  const content = Array.isArray(result.content) ? result.content : [];
  const text = content.find(item => item?.type === "text" && typeof item.text === "string")?.text;
  let data: unknown = result.structuredContent;
  if (data === undefined && typeof text === "string") {
    try { data = JSON.parse(text); }
    catch {
      if (!result.isError) {
        throw new Error(`Upstream FuseBase [${operation}] returned malformed JSON. Verify any write before retrying.`);
      }
      data = text;
    }
  }
  const failed = rejectedResult(data);
  if (result.isError || failed) {
    const reason = failed ?? data ?? text;
    throw new Error(`Upstream FuseBase [${operation}] error: ${detail(object(reason) ? reason.error ?? reason : reason)}`);
  }
  // New direct operations may explicitly return a scalar, including false or null.
  // Keep stricter operation-specific contracts and text fallback checks unchanged.
  if (acceptJsonValue && result.structuredContent !== undefined) return data;
  if (!object(data) && !Array.isArray(data)) {
    throw new Error(`Upstream FuseBase [${operation}] returned no valid tool content. Verify any write before retrying.`);
  }
  return data;
}

export class GatewayRpc {
  private channel?: Promise<Client>;
  private negotiated?: string;

  get protocolVersion() { return this.negotiated; }

  constructor(
    private readonly target: Gateway,
    private readonly url: string,
    private readonly token: string,
    private readonly timeoutMs: number,
    private readonly maxBytes: number,
  ) {}

  /**
   * The v2 SDK owns negotiation, request ids, headers, codecs and cancellation.
   * This fetch adapter bounds decoded data, selects one matching response from
   * an open SSE stream, and normalizes older FuseBase replies for the SDK.
   */
  private async exchange(init: RequestInit): Promise<Response> {
    // Gate calls are request/response only. Decline the SDK's optional standalone
    // legacy event stream without opening a persistent socket for each profile.
    if (init.method === "GET") return new Response(null, { status: 405 });
    if (init.method !== "POST" || typeof init.body !== "string") throw new Error("Unexpected gateway transport request.");
    const request: { id?: ReplyId; method: string; params?: JsonObject } = JSON.parse(init.body);
    const probe = request.method === "server/discover";
    const endpoint = redactDiagnosticUrl(this.url);
    const signal = requestTimeout(this.timeoutMs, init.signal);
    reportProgress("Contacting FuseBase gateway");
    try {
      // Only recover a known read that lost the connection before response headers.
      // Keep the original timeout and cancellation signal across the single retry.
      const send = () => fetch(this.url, { ...init, signal });
      let res: Response;
      try { res = await send(); }
      catch (error) {
        if (signal.aborted || !(error instanceof TypeError) || !object(error.cause) ||
            typeof error.cause.code !== "string" || !transientCodes.has(error.cause.code) ||
            !retryableRead(request.method, request.params, this.target)) throw error;
        reportProgress("Reconnecting to FuseBase for a read");
        await delay(200, undefined, { signal });
        res = await send();
      }
      const { data, text } = await readReply(res, request.id, this.maxBytes);
      const error = data?.error;
      const sessionId = res.headers.get("mcp-session-id");
      // The SDK can downgrade on generic HTTP errors. Report throttling, outages,
      // auth failures and explicit modern header/capability errors without retry.
      if (res.status === 429) {
        const hint = retryHint(res.headers);
        throw new Error(`HTTP 429 from ${endpoint}. Rate limit reached.${hint} Check write outcomes before retrying.`);
      }
      if (probe && object(error) && (error.code === -32020 || error.code === ProtocolErrorCode.MissingRequiredClientCapability)) {
        throw new Error(`Upstream FuseBase [${this.target}] discovery rejected: ${detail(error)}`);
      }
      if (probe && [400, 404, 405].includes(res.status)) {
        return data ? Response.json(data, { status: res.status }) : new Response(null, { status: res.status });
      }

      // Only an explicit transport rejection of an existing session can justify
      // replaying a potential write. A 5xx, arbitrary 404 or domain failure cannot.
      const missing = [400, 404, 410].includes(res.status) && !data?.result &&
        MISSING_SESSION.test(object(error) ? String(error.message) : data || /^\s*[[{]/.test(text) ? "" : text.slice(0, 512));
      if (missing && new Headers(init.headers).has("mcp-session-id")) throw new MissingSession();
      if (error !== undefined && (!probe || !res.ok)) throw new Error(`Upstream FuseBase [${this.target}] RPC error: ${detail(error)}`);
      if (!res.ok) throw new Error(`HTTP ${res.status} from ${endpoint}: ${redactUpstreamDetail(text.slice(0, 2000))}`);
      if (request.id === undefined) return new Response(null, { status: 202 });
      if (probe && object(error)) return Response.json({ ...data, id: request.id });
      if (!object(data?.result)) {
        throw new Error(`Upstream FuseBase [${this.target}] returned no valid JSON-RPC response for id ${request.id}. Verify any write before retrying.`);
      }
      const result = data.result;
      if (request.method === "initialize") {
        // Some older gateways returned just the negotiated version or session.
        if (result.protocolVersion == null && sessionId) result.protocolVersion = "2024-11-05";
        result.capabilities ??= { tools: {} };
        result.serverInfo ??= { name: this.target, version: "unknown" };
        return Response.json(data, { headers: sessionId ? { "mcp-session-id": sessionId } : {} });
      }
      if (request.method === "tools/call" && result.structuredContent !== undefined && result.content === undefined) {
        result.content = [];
      }
      return Response.json(data);
    } catch (error) {
      checkCancelled();
      if (signal.aborted || (error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name))) {
        throw this.timeout(request.method);
      }
      throw error;
    }
  }

  private timeout(method: string) {
    return new Error(`${this.target} MCP ${method} to ${redactDiagnosticUrl(this.url)} timed out after ${this.timeoutMs}ms. Check write outcomes before retrying.`);
  }

  private async negotiate(): Promise<Client> {
    const client = new Client({ name: "fusebase-mcp-bridge", version }, {
      versionNegotiation: { mode: "auto" },
      openTelemetry: envFlag(process.env, "FUSEBASE_OTEL"),
      inputRequired: { autoFulfill: false },
    });
    const transport = new StreamableHTTPClientTransport(new URL(this.url), {
      requestInit: { headers: { Authorization: `Bearer ${this.token}` }, redirect: "error" },
      fetch: (_url, init) => this.exchange(init ?? {}),
    });
    try {
      await client.connect(transport, { timeout: this.timeoutMs });
      this.negotiated = client.getNegotiatedProtocolVersion();
      return client;
    } catch (error) {
      await client.close().catch(() => {});
      if (error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout) throw this.timeout("discovery");
      throw error;
    }
  }

  async call(name: string, args: JsonObject, operation = name, acceptJsonValue = false): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      checkCancelled();
      const current = this.channel ??= sharedOperation(() => this.negotiate());
      let client: Client;
      try { client = await current; }
      catch (error) {
        if (this.channel === current) this.channel = undefined;
        throw error;
      }
      checkCancelled();
      try {
        // Use one typed request. callTool's header-refresh retry and automatic
        // multi-round input handling are inappropriate for a possible write.
        const result = await client.request({ method: "tools/call", params: { name, arguments: args } },
          { timeout: this.timeoutMs, signal: requestSignal() });
        return toolPayload(result, operation, acceptJsonValue && client.getNegotiatedProtocolVersion() === mcp.modernProtocol);
      } catch (error) {
        checkCancelled();
        if (error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout) throw this.timeout("tools/call");
        if (error instanceof SdkError || error instanceof ProtocolError) {
          throw new Error(`Upstream FuseBase [${this.target}] returned an invalid or unsupported response for ${operation}. Verify any write before retrying.`, { cause: error });
        }
        if (!(error instanceof MissingSession)) throw error;
        // All callers rejected by the same expired channel share a single new handshake.
        if (this.channel === current) {
          this.channel = undefined;
          this.negotiated = undefined;
        }
        if (attempt > 0) throw error;
      }
    }
  }
}

class MissingSession extends Error {
  constructor() { super("Upstream MCP session not found after initialization."); }
}
