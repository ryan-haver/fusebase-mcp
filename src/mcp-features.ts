import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { EXTENSION_ID, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { clientCapabilities, supportsForms, type ReviewPolicy } from "./mcp-input.js";
import { mcp, protocolInfo } from "./mcp-version.js";
import { supportsTasks } from "./mcp-tasks.js";
import { writeScope } from "./oauth.js";
import { object } from "./upstream-reply.js";

type Features = {
  review: ReviewPolicy;
  taskAfterMs: number;
  skills: readonly string[];
  resourceUpdates: boolean;
  dynamicTools: boolean;
  routingHeaders: boolean;
  openTelemetry: boolean;
  sessionCompletions: boolean;
  events: boolean;
  oauth: boolean;
  publicCard: boolean;
};
const features = new WeakMap<McpServer, Features>();

export function describeFeatures(server: McpServer, options: Features) {
  features.set(server, options);
}

/** Only report fixed policy and capability booleans. Never echo client metadata or request headers. */
export function connectionInfo(server: McpServer, ctx: ServerContext) {
  const info = protocolInfo(server, ctx);
  const policy = features.get(server);
  if (!policy) throw new Error("MCP features were not configured.");
  const modern = info.protocolVersion === mcp.modernProtocol;
  const caps = clientCapabilities(server, ctx);
  const ui = object(caps) && object(caps.extensions) ? caps.extensions[EXTENSION_ID] : undefined;
  const explorer = policy.skills.length > 0;
  return {
    ...info,
    features: {
      ...policy,
      ...(policy.oauth && { oauthWriteScope: Boolean(ctx.http?.authInfo?.scopes.includes(writeScope)) }),
      cacheHints: modern, events: modern && policy.events,
      interactiveForms: supportsForms(server, ctx),
      explorer, resultViews: explorer,
      clientSupportsExplorer: object(ui) && Array.isArray(ui.mimeTypes) && ui.mimeTypes.includes(RESOURCE_MIME_TYPE),
      backgroundReads: policy.taskAfterMs > 0 && Boolean(supportsTasks(ctx)),
      routingHeaders: modern && policy.routingHeaders,
    },
  };
}
