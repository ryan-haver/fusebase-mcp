import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  PROTOCOL_VERSION_META_KEY, ProtocolError, ProtocolErrorCode,
  type McpServer, type ServerContext, type ServerExtension,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import type { ClientProvider } from "./client.js";
import { pageContentHash } from "./content-hash.js";
import { requestScope } from "./mcp-input.js";
import { principal } from "./oauth.js";
import { mcp } from "./mcp-version.js";
import { CapacityError, toolRuntime } from "./tool-runtime.js";
import { contentVersionField, formatContent } from "./tools/page-content.js";
import { object } from "./upstream-reply.js";

// SEP-3415 (beta). Only advertise observations we can make without a background monitor.
class ProfileChanged extends Error {}
const pageName = "fusebase.page.changed";
const schemaName = "fusebase.schema.changed";
const identifier = z.string().regex(/^[a-zA-Z0-9_-]{1,255}$/);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const page = z.strictObject({ workspaceId: identifier, pageId: identifier, contentVersion: contentVersionField });
const schema = z.strictObject({ dashboardId: identifier, viewId: identifier });
const uri = z.string().startsWith("fusebase://");
const pageData = page.extend({ contentHash: digest, revision: z.number().int().nonnegative().optional(), uri });
const schemaData = schema.extend({ schemaHash: digest, uri });
const events = [
  {
    name: pageName, title: "Page changed", delivery: ["poll"],
    description: "Compare the latest page body or native Markdown revision to the previous poll. Intermediate edits can be missed.",
    inputSchema: z.toJSONSchema(page, { io: "input" }), payloadSchema: z.toJSONSchema(pageData),
  },
  {
    name: schemaName, title: "Database schema changed", delivery: ["poll"],
    description: "Compare a view's schema to the previous poll. Row edits and intermediate versions are excluded.",
    inputSchema: z.toJSONSchema(schema, { io: "input" }), payloadSchema: z.toJSONSchema(schemaData),
  },
];
const poll = z.object({
  name: z.string(), arguments: z.record(z.string(), z.unknown()).optional(),
  cursor: z.string().nullish(), maxEvents: z.number().int().positive().optional(),
  maxAgeMs: z.number().int().nonnegative().optional(),
});
const invalid = () => new ProtocolError(ProtocolErrorCode.InvalidParams, "Check the event arguments against events/list.");

function target(name: string, args: unknown) {
  if (name === pageName) {
    const input = page.safeParse(args);
    if (!input.success) throw invalid();
    return { name, params: input.data, async read(provider: ClientProvider) {
      const client = await provider();
      const { workspaceId, pageId, contentVersion } = input.data;
      const path = `fusebase://workspaces/${workspaceId}/pages/${pageId}`;
      if (contentVersion === "markdown_v3") {
        const note = await client.markdownNote(workspaceId, { action: "read", pageId });
        return pageData.parse({ ...input.data, contentHash: pageContentHash(note.markdown),
          revision: note.revision, uri: path + "/markdown-v3" });
      }
      const doc = await client.readPageDocument(workspaceId, pageId);
      return pageData.parse({ ...input.data, contentHash: pageContentHash(formatContent(doc, "html")), uri: path });
    } };
  }
  if (name === schemaName) {
    const input = schema.safeParse(args);
    if (!input.success) throw invalid();
    return { name, params: input.data, async read(provider: ClientProvider) {
      const { dashboardId, viewId } = input.data;
      const { schemaHash } = await (await provider()).getViewSchema(dashboardId, viewId);
      return schemaData.parse({ ...input.data, schemaHash, uri: `fusebase://dashboards/${dashboardId}/views/${viewId}/schema` });
    } };
  }
  throw new ProtocolError(-32023, "Unknown event. Check events/list.", { kind: "event" });
}

const key = randomBytes(32);
const lifetime = 24 * 60 * 60 * 1000;
const sign = (...fields: unknown[]) => createHmac("sha256", key).update(JSON.stringify(fields)).digest("base64url");

// The server retains no event history or workspace data. Bind the cursor to the authenticated
// handler, active profile and normalized target so other subscriptions always start afresh.
function previous(cursor: string, owner: string, now: number, age = lifetime) {
  if (cursor.length > 110 || !/^\d{13}\.[\w-]{43}\.[\w-]{43}$/.test(cursor)) return;
  const [time, snapshot, signature] = cursor.split(".");
  if (Number(time) > now || now - Number(time) > Math.min(age, lifetime)) return;
  if (timingSafeEqual(Buffer.from(signature), Buffer.from(sign(owner, time, snapshot)))) return snapshot;
}

function modern(ctx: ServerContext) {
  const env = ctx.mcpReq.envelope;
  if (!env || !(PROTOCOL_VERSION_META_KEY in env) || env[PROTOCOL_VERSION_META_KEY] !== mcp.modernProtocol) {
    throw new ProtocolError(ProtocolErrorCode.MethodNotFound, "Events require MCP " + mcp.modernProtocol + ".");
  }
}

export function eventExtension(
  server: () => McpServer, profile: () => string | undefined, provider: ClientProvider,
): ServerExtension {
  return {
    id: "io.modelcontextprotocol/events",
    setup(extension) {
      extension.capability({ listChanged: false });
      extension.setRequestHandler("events/list", { params: z.object({ cursor: z.string().optional() }).optional() }, (params, ctx) => {
        modern(ctx);
        if (params?.cursor !== undefined) throw invalid();
        return { events };
      });
      extension.setRequestHandler("events/poll", { params: poll }, async (params, ctx) => {
        modern(ctx);
        const request = target(params.name, params.arguments);
        const host = server();
        const active = profile();
        const owner = sign(requestScope(host), active, principal(ctx.http?.authInfo), request.name, request.params);
        const runtime = toolRuntime(host);
        const data = await runtime.read(host, "event_poll", request.name, ctx, async () => {
          const value = await request.read(provider);
          ctx.mcpReq.signal.throwIfAborted();
          if (active !== profile()) throw new ProfileChanged();
          return value;
        }).catch((error: unknown) => {
          if (error instanceof CapacityError) {
            throw new ProtocolError(-32025, "Poll capacity reached.", { limit: "concurrentOperations", max: runtime.snapshot().limit });
          }
          if (error instanceof Error && error.cause instanceof ProfileChanged) {
            throw new ProtocolError(-32024, "Profile changed. Restart the poll.");
          }
          throw new ProtocolError(ProtocolErrorCode.InternalError, "Cannot read the latest snapshot. Check access to the selected resource.");
        });
        const now = Date.now();
        const snapshot = sign(owner, data);
        const before = params.cursor == null ? undefined : previous(params.cursor, owner, now, params.maxAgeMs);
        return {
          events: before && before !== snapshot ? [{
            eventId: sign(owner, params.cursor, snapshot), name: request.name, timestamp: new Date(now).toISOString(), data,
          }] : [],
          cursor: [now, snapshot, sign(owner, String(now), snapshot)].join("."),
          truncated: params.cursor != null && !before, hasMore: false, nextPollMs: 30_000,
        };
      });
    },
  };
}

// The 2.5 SDK validates Mcp-Name for core methods and Tasks. Extend it for Events over HTTP.
export function eventHeaderError(body: unknown, header: string | string[] | undefined) {
  if (!object(body) || body.method !== "events/poll" || !object(body.params) || typeof body.params.name !== "string") return;
  const name = body.params.name;
  if (header === name || header === "=?base64?" + Buffer.from(name).toString("base64") + "?=") return;
  return {
    jsonrpc: "2.0", id: typeof body.id === "string" || typeof body.id === "number" ? body.id : null,
    error: { code: -32020, message: "Mcp-Name must match the event name." },
  };
}
