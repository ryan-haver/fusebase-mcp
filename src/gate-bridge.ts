import { z } from "zod";
import { sharedOperation } from "./request-context.js";
import { GatewayRpc, type Gateway } from "./gateway-rpc.js";
export { parseSseMessages } from "./gateway-rpc.js";
/**
 * FuseBase Gate & Dashboards Direct MCP Bridge
 *
 * Implements direct HTTP Streamable MCP client connectivity to FuseBase's official
 * remote MCP gateways:
 *   - Gate MCP:       https://gate-mcp.thefusebase.com/mcp
 *   - Dashboards MCP: https://dashboards-mcp.thefusebase.com/mcp
 *
 * Supports token authentication (Authorization: Bearer <token>), automatic session
 * negotiation (server/discover with legacy initialize fallback), tenant identity auto-discovery (whoami), and execution
 * of official platform operations.
 */

import type { FusebaseFolder, FusebaseNote, FusebaseWorkspace } from "./types.js";

export { redactUpstreamDetail } from "./error-redaction.js";

export interface GateBridgeConfig {
  gateUrl?: string;
  dashboardsUrl?: string;
  gateToken?: string;
  dashboardsToken?: string;
  token?: string; // Unified token fallback
  /** False when a caller has already resolved credentials for a specific profile. */
  useEnvironment?: boolean;
  /** Per-request timeout in ms (default 30 s, or GATE_MCP_TIMEOUT_MS). */
  timeoutMs?: number;
  /** Decompressed JSON or SSE bytes for one RPC. */
  maxResponseBytes?: number;
}

export interface GateIdentity {
  orgId: string;
  orgDomain?: string;
  userId?: string;
  defaultWorkspaceId?: string;
  permissions: string[];
  serverName: string;
  serverVersion: string;
}

const org = z.looseObject({ id: z.string().nullish(), orgDomain: z.string().nullish() });
const identityPayload = z.looseObject({
  org: org.nullish(),
  auth: z.looseObject({
    org: org.nullish(),
    subject: z.looseObject({ userId: z.union([z.string(), z.number()]).nullish() }).nullish(),
    permissions: z.array(z.string()).nullish(),
    scopes: z.array(z.looseObject({ scope_type: z.string().optional(), scope_id: z.string().optional() })).nullish(),
  }).nullish(),
  defaults: z.looseObject({
    defaultWorkspaceId: z.string().nullish(),
    toolArgs: z.looseObject({
      orgId: z.string().optional(), scope_id: z.string().optional(), scope_type: z.string().optional(),
    }).nullish(),
  }).nullish(),
  hosts: z.looseObject({ fusebaseWebClientHost: z.string().nullish() }).nullish(),
  server: z.looseObject({ name: z.string().optional(), version: z.string().optional() }).nullish(),
});
export type GatewayWhoami = z.infer<typeof identityPayload>;

export class GatewayIdentityError extends Error {
  constructor() { super("Gateway identity must identify exactly one FuseBase organization. Check the token scope."); }
}

export function gatewayIdentity(value: GatewayWhoami): GateIdentity {
  const defaults = value.defaults?.toolArgs;
  const ids = new Set([value.auth?.org?.id, value.org?.id, defaults?.orgId,
    defaults?.scope_type === "org" ? defaults.scope_id : undefined]
    .map(id => id?.trim()).filter((id): id is string => Boolean(id)));
  if (!ids.size) {
    for (const scope of value.auth?.scopes ?? []) {
      if (scope.scope_type === "org" && scope.scope_id?.trim()) ids.add(scope.scope_id.trim());
    }
  }
  // Older gateways can omit scope_type. Only use that legacy hint if no organization was reported.
  if (!ids.size && !defaults?.scope_type && defaults?.scope_id?.trim()) ids.add(defaults.scope_id.trim());
  if (ids.size !== 1) throw new GatewayIdentityError();
  const [orgId] = ids;
  const base = value.hosts?.fusebaseWebClientHost;
  const orgDomain = value.org?.orgDomain || value.auth?.org?.orgDomain || (orgId && base ? `${orgId}.${base}` : undefined);
  return {
    orgId, orgDomain,
    userId: value.auth?.subject?.userId?.toString(),
    defaultWorkspaceId: value.defaults?.defaultWorkspaceId || undefined,
    permissions: value.auth?.permissions ?? [],
    serverName: value.server?.name || "fusebase-gateway",
    serverVersion: value.server?.version || "unknown",
  };
}

export interface UpstreamToolSummary {
  name: string;
  title?: string;
  description?: string;
  outputSummary?: Record<string, unknown>;
  schemaVersion?: string;
  dangerous?: boolean;
}

export type UpstreamSchemaMode = "input" | "output" | "both" | "summary" | "full";

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;
// These Gate schemas reject all tenant defaults, even a root orgId.
const UNSCOPED_GATE_READS = new Set(["getHealth", "listPermissionCatalog", "resolveOperationPermissions"]);

function positiveLimit(value: number | string, name: string): number {
  if (!/^\d+$/.test(String(value)) || Number(value) <= 0 || Number(value) > 2_147_483_647) {
    throw new Error(`${name} must be a positive integer no greater than 2147483647.`);
  }
  return Number(value);
}

export class FusebaseGateBridge {
  private readonly targets: Partial<Record<Gateway, GatewayRpc>> = {};
  private readonly identities: Partial<Record<Gateway, Promise<GateIdentity>>> = {};

  constructor(config: GateBridgeConfig) {
    const env = config.useEnvironment === false ? {} : process.env;
    const gate = config.gateToken || config.token || env.FUSEBASE_GATE_TOKEN || env.GATE_MCP_TOKEN || env.FUSEBASE_TOKEN;
    const dashboards = config.dashboardsToken || config.token || env.FUSEBASE_DASHBOARDS_TOKEN || env.DASHBOARDS_MCP_TOKEN || env.FUSEBASE_TOKEN;
    const timeout = positiveLimit(config.timeoutMs ?? process.env.GATE_MCP_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS, "GATE_MCP_TIMEOUT_MS");
    const maxBytes = positiveLimit(config.maxResponseBytes ?? process.env.GATE_MCP_MAX_RESPONSE_BYTES ?? DEFAULT_MAX_BYTES, "GATE_MCP_MAX_RESPONSE_BYTES");
    if (gate) {
      const url = config.gateUrl || process.env.GATE_MCP_URL || "https://gate-mcp.thefusebase.com/mcp";
      this.targets.gate = new GatewayRpc("gate", url, gate, timeout, maxBytes);
    }
    if (dashboards) {
      const url = config.dashboardsUrl || process.env.DASHBOARDS_MCP_URL || "https://dashboards-mcp.thefusebase.com/mcp";
      this.targets.dashboards = new GatewayRpc("dashboards", url, dashboards, timeout, maxBytes);
    }
  }

  get isConfigured(): boolean { return this.hasGate || this.hasDashboards; }
  get hasGate(): boolean { return Boolean(this.targets.gate); }
  get hasDashboards(): boolean { return Boolean(this.targets.dashboards); }
  protocolVersion(target: Gateway) { return this.targets[target]?.protocolVersion; }

  /** Limit a single client to verified routes without mutating the shared bridge or reconnecting. */
  forTargets(verified: ReadonlySet<Gateway>): FusebaseGateBridge {
    const subset = new FusebaseGateBridge({ useEnvironment: false });
    for (const target of verified) {
      subset.targets[target] = this.rpc(target);
      subset.identities[target] = this.identities[target];
    }
    return subset;
  }

  private rpc(target: Gateway = this.hasGate ? "gate" : "dashboards") {
    const rpc = this.targets[target];
    if (!rpc) throw new Error(`No token configured for target '${target}'. Set FUSEBASE_${target.toUpperCase()}_TOKEN.`);
    return rpc;
  }

  private async readObject(name: string, args: Record<string, unknown>, target?: Gateway) {
    const value = await this.rpc(target).call(name, args);
    if (!isRecord(value)) throw new Error(`Upstream FuseBase [${name}] returned an invalid object.`);
    return value;
  }

  /**
   * Initialize bridge and auto-discover identity from upstream. Concurrent callers share
   * one in-flight initialisation; a failed one is forgotten so a later call can retry.
   */
  init(): Promise<GateIdentity> {
    return this.getIdentity();
  }

  getIdentity(target: Gateway = this.hasGate ? "gate" : "dashboards"): Promise<GateIdentity> {
    return this.identities[target] ??= sharedOperation(() => this.whoami(target)).then(gatewayIdentity).catch(error => {
      delete this.identities[target];
      throw error;
    });
  }

  /** Health and diagnostics use fresh identity queries, independent of the defaults cache. */
  async whoami(target?: Gateway): Promise<GatewayWhoami> {
    const result = await this.readObject("whoami", {}, target);
    const parsed = identityPayload.safeParse(gatePayload(result));
    if (!parsed.success) throw new Error("Upstream FuseBase [whoami] returned an invalid identity.");
    const identity = parsed.data;
    if (!identity.auth && !identity.org && !identity.defaults) {
      throw new Error("Upstream FuseBase [whoami] returned no identity.");
    }
    return identity;
  }

  async toolsList(target?: Gateway): Promise<UpstreamToolSummary[]> {
    const { tools } = await this.readObject("tools_list", {}, target);
    if (!Array.isArray(tools)) throw new Error("Upstream FuseBase [tools_list] returned no valid tools array.");
    const names = new Set<string>();
    for (const tool of tools) {
      if (!isRecord(tool) || typeof tool.name !== "string" || !tool.name || tool.name !== tool.name.trim() || names.has(tool.name) ||
          [tool.title, tool.description, tool.schemaVersion].some(value => value !== undefined && typeof value !== "string") ||
          (tool.dangerous !== undefined && typeof tool.dangerous !== "boolean")) {
        throw new Error("Upstream FuseBase [tools_list] returned invalid or duplicate operation metadata.");
      }
      names.add(tool.name);
    }
    return tools;
  }

  async toolsDescribe(name: string, target?: Gateway, schemaMode?: UpstreamSchemaMode) {
    return this.readObject("tools_describe", { name, ...(schemaMode ? { schemaMode } : {}) }, target);
  }

  async promptsSearch(groups: string[], target?: Gateway) {
    return this.readObject("prompts_search", { groups }, target);
  }

  /**
   * Execute an operation via upstream tool_call
   * Automatically provides default scope_type/scope_id/orgId if the tool requires them
   */
  async toolCall(
    opId: string,
    args: Record<string, unknown> = {},
    target?: "gate" | "dashboards",
    options: { applyDefaults?: boolean; acceptJsonValue?: boolean } = {},
  ): Promise<unknown> {
    const effectiveTarget = target || (this.hasGate ? "gate" : "dashboards");
    const exact = options.applyDefaults === false || (effectiveTarget === "gate" && UNSCOPED_GATE_READS.has(opId));
    const identity = exact ? undefined : await this.getIdentity(effectiveTarget);

    const mergedArgs: Record<string, unknown> = { ...args };

    // Auto-inject org scope if opId is a scoped operation and caller omitted it
    if (identity?.orgId) {
      if (
        opId === "getAllDatabases" ||
        opId === "getDashboards" ||
        opId === "listTokens"
      ) {
        if (!mergedArgs.scope_type) mergedArgs.scope_type = "org";
        if (!mergedArgs.scope_id) {
          if (mergedArgs.scope_type !== "org") throw new Error("Supply scope_id for a non-organization scope.");
          mergedArgs.scope_id = identity.orgId;
        }
      } else if (
        opId === "createToken" ||
        opId === "updateToken" ||
        opId === "getToken" ||
        opId === "revokeToken"
      ) {
        // Strict Gate schemas: reject root orgId or scope parameters
      } else {
        if (effectiveTarget === "gate" && !mergedArgs.orgId) {
          mergedArgs.orgId = identity.orgId;
        }
        if (!mergedArgs.orgId && (opId === "listIsolatedStores" || opId === "createIsolatedStore" || opId.startsWith("isolatedStore") || opId.startsWith("listIsolated"))) {
          mergedArgs.orgId = identity.orgId;
        }
      }

      // If workspaceId is omitted for workspace-scoped Gate operations, provide default
      if (
        effectiveTarget === "gate" &&
        !mergedArgs.workspaceId &&
        (opId.includes("Workspace") || opId.includes("Note") || opId.includes("Folder")) &&
        opId !== "listWorkspaces" &&
        opId !== "createWorkspace"
      ) {
        mergedArgs.workspaceId = identity.defaultWorkspaceId || "default";
      }
    }

    return this.rpc(effectiveTarget).call("tool_call", { opId, args: mergedArgs }, opId, options.acceptJsonValue);
  }
}

// ─── Gate → web-shape normalisers (COR-6) ─────────────────────────────
// In token-only mode the client answers from Gate; these map the Gate SDK contracts
// (vendor/fusebase-gate-sdk types) onto the shapes the web API returns, so callers and
// tools see the same objects either way. Fields Gate doesn't provide get neutral values.

/** Gate `OrgWorkspaceContract`. */
export interface GateWorkspace {
  id: string;
  orgId?: string;
  title?: string | null;
  isDefault?: boolean;
  color?: string | null;
  role?: string | null;
}

/** Gate `WorkspaceNoteSummaryContract` (notes and folders), optionally with content. */
export interface GateNoteSummary {
  globalId: string;
  contentVersion?: "v2" | "markdown_v3";
  title?: string | null;
  parentId?: string | null;
  md?: string;
  createdAt?: number;
  updatedAt?: number;
  authorUserId?: number;
  lastEditorUserId?: number | null;
}

/** Gate's default folder id; used where Gate omits a parent. */
const GATE_DEFAULT_FOLDER = "default";

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

/** The payload of a Gate tool_call result (`{ ok, data }` envelope, or the bare payload). */
export function gatePayload(res: unknown): Record<string, unknown> {
  if (isRecord(res) && isRecord(res.data)) return res.data;
  return isRecord(res) ? res : {};
}

/** Read `key` from a Gate result as an array, or throw naming the operation. */
export function gateList(res: unknown, key: string, opId: string): unknown[] {
  const list = gatePayload(res)[key];
  if (!Array.isArray(list)) {
    throw new Error(`Gate ${opId} returned no ${key} array.`);
  }
  return list;
}

/** Read the object at `key` from a Gate result, or undefined. */
export function gateItem(res: unknown, key: string): Record<string, unknown> | undefined {
  const item = gatePayload(res)[key];
  return isRecord(item) ? item : undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v !== "" ? v : undefined;
}

export function toGateWorkspace(v: unknown): GateWorkspace | undefined {
  if (!isRecord(v) || !str(v.id)?.trim() || (v.orgId != null && !str(v.orgId)?.trim())) return undefined;
  return {
    id: String(v.id),
    orgId: str(v.orgId),
    title: str(v.title) ?? null,
    isDefault: v.isDefault === true,
    color: str(v.color) ?? null,
    role: str(v.role) ?? null,
  };
}

export function toGateNote(v: unknown): GateNoteSummary | undefined {
  if (!isRecord(v) || !str(v.globalId)?.trim()) return undefined;
  return {
    globalId: String(v.globalId),
    ...(v.contentVersion === "markdown_v3" || v.contentVersion === "v2" ? { contentVersion: v.contentVersion } : {}),
    title: str(v.title) ?? null,
    parentId: str(v.parentId) ?? null,
    md: typeof v.md === "string" ? v.md : undefined,
    createdAt: typeof v.createdAt === "number" ? v.createdAt : undefined,
    updatedAt: typeof v.updatedAt === "number" ? v.updatedAt : undefined,
    authorUserId: typeof v.authorUserId === "number" ? v.authorUserId : undefined,
    lastEditorUserId: typeof v.lastEditorUserId === "number" ? v.lastEditorUserId : undefined,
  };
}

export function gateWorkspaceToFusebase(ws: GateWorkspace, orgId: string): FusebaseWorkspace {
  return {
    orgId: ws.orgId || orgId,
    workspaceId: ws.id,
    title: ws.title || ws.id,
    color: ws.color || "",
  };
}

export function gateNoteToFusebase(
  note: GateNoteSummary,
  workspaceId: string,
  type: "note" | "folder" = "note",
): FusebaseNote {
  return {
    globalId: note.globalId,
    ...(note.contentVersion && { contentVersion: note.contentVersion }),
    parentId: note.parentId || GATE_DEFAULT_FOLDER,
    createdAt: note.createdAt ?? 0,
    dateAdded: note.createdAt ?? 0,
    dateUpdated: note.updatedAt ?? 0,
    updatedAt: note.updatedAt ?? 0,
    type,
    role: "",
    title: note.title || "",
    url: "",
    shared: false,
    isSharedForPortal: false,
    favorite: false,
    lastChangeBy: note.lastEditorUserId ?? 0,
    cntNotes: 0,
    size: 0,
    editnote: false,
    isEncrypted: false,
    isCompleted: false,
    workspaceId,
    isImported: false,
    isFullwidth: false,
    userId: note.authorUserId ?? 0,
    isReady: true,
    outliner: false,
    emoji: "",
    isPortalShare: false,
  };
}

/**
 * Gate folder list → the web menu shape (`/gwapi2/ft:notes/menu?type=folder`), whose ids
 * carry a `notesFolder#` prefix that list_folders and the folder cache strip.
 */
export function gateFoldersToFusebase(folders: GateNoteSummary[]): FusebaseFolder[] {
  const parents = new Set(folders.map((f) => f.parentId).filter((p): p is string => Boolean(p)));
  return folders.map((f, index) => ({
    type: "folder",
    id: `notesFolder#${f.globalId}`,
    parentId: f.parentId || GATE_DEFAULT_FOLDER,
    hasChildren: parents.has(f.globalId),
    name: f.title || "",
    icon: "",
    createdAt: f.createdAt ?? 0,
    updatedAt: f.updatedAt ?? 0,
    isShared: false,
    children: [],
    index,
  }));
}
