import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  acceptedContent, CLIENT_CAPABILITIES_META_KEY, createRequestStateCodec, inputRequired,
  type CallToolResult, type InputRequiredResult, type McpServer, type ServerContext,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { principal } from "./oauth.js";
import { isReadOperation } from "./tool-effects.js";
import { toolRuntime, type InputOutcome } from "./tool-runtime.js";
import { object } from "./upstream-reply.js";

export type ReviewPolicy = "off" | "auto" | "destructive" | "writes";
export function reviewPolicy(value?: string): ReviewPolicy {
  const mode = value?.trim().toLowerCase() ?? "auto";
  if (mode === "off" || mode === "auto" || mode === "destructive" || mode === "writes") return mode;
  throw new Error("FUSEBASE_REVIEW must be auto, destructive, writes or off.");
}

const lifetime = 300;
export const requestState = createRequestStateCodec<string>({
  key: randomBytes(32), ttlSeconds: lifetime,
  bind: ctx => JSON.stringify([ctx.mcpReq.method, ctx.sessionId, principal(ctx.http?.authInfo)]),
});

// Only a signed, single-use nonce crosses the wire. Keep a digest in memory for the original
// normalized arguments and identity, never the caller's text, file contents or credentials.
const pending = new Map<string, { digest: string; expires: number }>();
type Options = { profile: () => string | undefined; review: ReviewPolicy; scope: string };
const settings = new WeakMap<McpServer, Options>();

export function configureInput(server: McpServer, profile: Options["profile"], review: ReviewPolicy) {
  settings.set(server, { profile, review, scope: randomUUID() });
}

export function setHttpInputScope(server: McpServer, scope: string) {
  const opts = settings.get(server);
  if (opts) opts.scope = scope;
}

/** Stdio owns one scope per connection. HTTP owns one per listening server. */
export function requestScope(server: McpServer) {
  const config = settings.get(server);
  if (!config) throw new Error("Missing MCP request scope.");
  return config.scope;
}

export function clientCapabilities(server: McpServer, ctx: ServerContext) {
  const envelope = ctx.mcpReq.envelope;
  return envelope && CLIENT_CAPABILITIES_META_KEY in envelope
    ? envelope[CLIENT_CAPABILITIES_META_KEY] : server.server.getClientCapabilities();
}

export function supportsForms(server: McpServer, ctx: ServerContext) {
  const capabilities = clientCapabilities(server, ctx);
  if (!object(capabilities) || !object(capabilities.elicitation)) return false;
  const elicitation = capabilities.elicitation;
  return object(elicitation.form) || Object.keys(elicitation).length === 0;
}

// Form schemas allow only a subset of JSON Schema. Strip unknown keys when parsing responses.
const confirmSchema = z.object({
  confirmed: z.boolean().describe("I reviewed the target and approve this action once."),
});
const searchSchema = z.object({
  query: z.string().trim().min(1).max(512).describe("Search phrase or exact tag name"),
});
const impact = new Set([
  "trash_workspace_items", "fusebase_token_create", "fusebase_token_revoke", "invite_portal_client", "publish_page_to_portal",
  "fusebase_cli_init", "create_portal", "create_isolated_store", "create_isolated_store_checkpoint",
  "fusebase_cli_deploy", "fusebase_cli_sidecar_add", "fusebase_cli_sidecar_remove", "fusebase_cli_app_update", "fusebase_cli_secret_create",
  "create_portal_magic_link", "trigger_automation_flow", "fusebase_work_trigger_n8n", "execute_isolated_sql", "fusebase_direct_tool_call",
]);

function needsReview(name: string, args: Record<string, unknown>, policy: ReviewPolicy) {
  if (policy === "off" || name === "set_tool_tier" || name === "switch_active_profile" || isReadOperation(name, args)) return false;
  if (policy === "writes") return true;
  return name.startsWith("delete_") || impact.has(name) ||
    (name === "batch_put_database_data" && Array.isArray(args.rows) && args.rows.some(row => !object(row) || !row.create_new_row)) ||
    (name === "update_automation_flow" && (args.type === "CHANGE_STATUS" || args.type === "LOCK_AND_PUBLISH")) ||
    ((name === "create_database" || name === "update_database") && args.isPublic === true) ||
    (name === "fusebase_cli_update" && args.dryRun === false) ||
    (name === "update_page_content" && args.replace !== false) ||
    (name === "unlink_database_rows" && (!args.sourceRowUuid || !args.targetRowUuid)) ||
    (name === "apply_isolated_sql_migrations" && args.dryRun === false) ||
    (name === "attach_gate_file" && Boolean(args.upload)) ||
    (name === "download_attachment" && args.overwrite === true);
}

const targets = [
  "workspaceId", "pageId", "folderId", "targetWorkspaceId", "databaseId", "dashboardId", "viewId", "columnKey",
  "taskId", "flowId", "portalId", "rowId", "rowUuid", "sourceRowUuid", "targetRowUuid", "relationId", "projectId",
  "storeId", "stage", "revision", "orgId", "accessMode", "domain", "opId", "tokenId", "environment", "target", "status", "type",
];

function reviewMessage(name: string, args: Record<string, unknown>, profile?: string) {
  const safe = (value: unknown) => String(value).replace(/[^A-Za-z0-9_.-]/g, "?").slice(0, 100);
  const lines = [`Approve one FuseBase action (${name})?`, "Profile " + safe(args.profile || profile || "default")];
  for (const key of targets) {
    if (typeof args[key] === "string" || typeof args[key] === "number") lines.push(key + " = " + safe(args[key]));
  }
  if (Array.isArray(args.itemIds)) {
    const count = args.itemIds.length;
    lines.push(`${count} ${count === 1 ? "item" : "items"} (${args.itemIds.slice(0, 5).map(safe).join(", ")}${count > 5 ? ", …" : ""})`);
  }
  if (name === "update_page_content" && args.replace) {
    lines.push("This replaces the current page contents.");
    if (args.contentVersion === "markdown_v3" && typeof args.markdown === "string") {
      lines.push(args.markdown.trim() ? `Native Markdown, ${Buffer.byteLength(args.markdown)} bytes.` : "This clears the entire page.");
      lines.push("Draft SHA-256 " + createHash("sha256").update(args.markdown).digest("hex"));
    }
  }
  if (name === "batch_put_database_data" && Array.isArray(args.rows)) {
    const updates = args.rows.filter(row => object(row) && !row.create_new_row);
    lines.push(`Updating ${updates.length} of ${args.rows.length} rows.`);
  }
  if (name === "fusebase_token_create" && Array.isArray(args.permissions) && Array.isArray(args.scopes)) {
    lines.push(`Creates a token with ${args.permissions.length} permissions.`);
    lines.push(args.scopes.length ? `Requested scopes (${args.scopes.length}). Review the full list in the tool arguments.`
      : "An empty scope list grants the requested permissions across the verified organization.");
    lines.push(args.expiresAt ? "Requested expiry " + args.expiresAt : "No expiry requested.");
  }
  if (name === "fusebase_cli_init") lines.push("This creates a hosted product and local files. The CLI has no product deletion command.");
  if (name === "create_portal") lines.push("This creates a client portal. Check its public domain and initial access mode.");
  if (name === "create_isolated_store" || name === "create_isolated_store_checkpoint") lines.push("This creates a persistent store or checkpoint. There is no matching delete tool.");
  if (name === "fusebase_cli_deploy") {
    lines.push(args.app ? "Deploy app " + safe(args.app) : "Deploy ALL apps in this product.");
    lines.push(args.skipStoreProvision ? "Store provisioning disabled." : "The CLI can provision isolated stores.");
  }
  if (name === "fusebase_cli_app_update") {
    lines.push("Hosted app " + safe(args.appIdOrPath));
    if (typeof args.access === "string") {
      if (!args.access.trim()) lines.push("This removes ALL app access grants.");
      else {
        lines.push("This replaces the entire app access list.");
        if (args.access.split(",").some(entry => /^visitor(?:\s*:|$)/i.test(entry.trim()))) lines.push("This allows visitor access.");
      }
    }
    if (args.permissions !== undefined) lines.push("This replaces resource permissions and may add Gate privileges.");
    if (args.syncGatePermissions) lines.push("This can add Gate permissions inferred from the app code.");
  }
  if (name === "attach_gate_file" && args.upload) lines.push("This creates a public file even if the page is private.");
  if (args.isPublic === true) lines.push("This requests a public database.");
  if (name === "publish_page_to_portal") lines.push(args.publish ? "This shares a page on the client portal." : "This removes the page from the client portal.");
  if (name === "invite_portal_client") {
    lines.push("This may send an invitation by email.");
    lines.push(args.isFullAccess ? "Grants access to all portal pages." : "Grants access to shared and public pages only.");
  }
  lines.push("Review the complete tool arguments in your client. Decline if any detail is unexpected.");
  return lines.join("\n");
}

function stopped(message: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text: message }], _meta: { code: "INPUT_REQUIRED", started: false } };
}

function digest(options: Options, name: string, args: Record<string, unknown>) {
  // Equivalent requests may reorder object properties between HTTP rounds. Array order is significant.
  const json = JSON.stringify([options.scope, options.profile(), options.review, name, args], (_key, value: unknown) =>
    object(value) ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a === b ? 0 : 1)) : value);
  return createHash("sha256").update(json).digest("hex");
}

/** Return before entering the tool runtime while waiting for a person. Nothing upstream has started. */
export function requestInput(
  server: McpServer, name: string, args: Record<string, unknown>, ctx: ServerContext,
): CallToolResult | Promise<InputRequiredResult> | undefined {
  const options = settings.get(server);
  if (!options) return;
  const audit = (outcome: InputOutcome) => toolRuntime(server).logInput(name, outcome);
  const query = name === "search_pages" && args.query === undefined;
  const review = needsReview(name, args, options.review);
  const nonce = ctx.mcpReq.requestState<string>();
  const responses = ctx.mcpReq.inputResponses;
  if (nonce !== undefined || responses || ctx.mcpReq.droppedInputResponseKeys?.length) {
    const original = nonce && pending.get(nonce);
    if (nonce) pending.delete(nonce);
    if ((!review && !query) || !original || original.expires <= Date.now() || original.digest !== digest(options, name, args)) {
      audit("invalid");
      return stopped("This request changed, expired or was already answered. Start a new request.");
    }
    if (query) {
      const response = acceptedContent(responses, "search", searchSchema);
      if (!response) {
        audit("declined");
        return stopped("Search cancelled. Provide query explicitly to search again.");
      }
      args.query = response.query;
    } else if (!acceptedContent(responses, "review", confirmSchema)?.confirmed) {
      audit("declined");
      return stopped("The action was not approved. No changes were made.");
    }
    audit("accepted");
    return;
  }
  if (!review && !query) return;
  if (!supportsForms(server, ctx)) {
    audit(query || options.review !== "auto" ? "blocked" : "skipped");
    if (query) return stopped("Provide query to search_pages. This client does not offer form input.");
    if (options.review !== "auto") return stopped("Server policy requires review in a client with form elicitation. No changes were made.");
    return;
  }
  for (const [id, entry] of pending) {
    if (entry.expires > Date.now()) break;
    pending.delete(id);
  }
  if (pending.size >= 2048) {
    audit("blocked");
    return stopped("Too many requests are waiting for input. Try again later.");
  }
  const id = randomUUID();
  const profile = options.profile();
  pending.set(id, { digest: digest(options, name, args), expires: Date.now() + lifetime * 1000 });
  return requestState.mint(id, ctx).then(token => {
    audit("requested");
    return inputRequired({
      requestState: token,
      inputRequests: query
        ? { search: inputRequired.elicit({ message: "What would you like to find in this FuseBase workspace?", requestedSchema: searchSchema }) }
        : { review: inputRequired.elicit({ message: reviewMessage(name, args, profile), requestedSchema: confirmSchema }) },
    });
  }).catch(error => {
    pending.delete(id);
    throw error;
  });
}
