import { cellValue, checkedBatchResponse, DashboardWrites, validateRows, type BatchResponse } from "./dashboard-writes.js";
import {
  checkRows, gateFilters, migrationBundle, migrationReceipt, migrationStatus, sqlExecution, sqlInsert, sqlQuery,
  sqlSelection, sqlStore, sqlStores, sqlTables, type MigrationLock, type SqlConditions,
} from "./isolated-sql.js";
import { defaultView, normalizedName, resolveTable, uniqueTable, type ListedTable } from "./dashboard-selection.js";
import { dataParams, planViewUpdate, type ViewUpdates, type DataOptions } from "./dashboard-query.js";
import { csvMapping, type CsvMapping, type CsvDelimiter } from "./csv-import.js";
import { keyedWriteLock } from "./write-lock.js";
import { z } from "zod";
import { assertTenantHost, sameTenantHost } from "./config.js";
import { collectTaskPages } from "./task-pagination.js";
import type { GateContent } from "./gate-content.js";
import type { Gateway } from "./gateway-rpc.js";
import { GateDirectory } from "./gate-directory.js";
import { checkRelation, checkedViewData, DashboardCatalog, DashboardReads, formatRows, readViewSchema, resolveColumn, rowIds, type Dashboard, type DashboardResult, type Database, type SchemaItem, type ViewSchema } from "./dashboard-reads.js";
import { checkPageEntries, checkPageWindow, checkWorkspaces, ListingError } from "./page-listing.js";
import { changeGateTag, checkedGateNotes, collectGateFolders, createdPageId, verifyNoteWorkspace, gateMarkdownNote, isoSeconds, pageVersion, listGateTags, searchGatePages, transferNote, type TransferOptions, type MarkdownOperation, type PageSearch } from "./gate-notes.js";
/**
 * Fusebase HTTP client — wraps all API calls to the Fusebase platform.
 * Auth is cookie-based (browser session cookies).
 * Supports automatic 401 retry via Playwright-based cookie refresh.
 * Logs all API calls to data/api_log.jsonl for debugging and learning.
 */

import * as fs from "fs";
import { receiveAttachment, type DownloadOptions } from "./attachments.js";
import { checkCancelled, reportProgress, requestTimeout, sharedOperation, waitForRequest } from "./request-context.js";
import { dispatchWebRequest } from "./web-dispatch.js";
import { accepted, webResponse } from "./web-response.js";
import { retryHint } from "./upstream-reply.js";
import { readBoundedText } from "./response-body.js";
import { ProxyAgent } from "undici";
import {
  FusebaseGateBridge,
  gateFoldersToFusebase,
  gateItem,
  gateList,
  gatePayload,
  gateNoteToFusebase,
  gateWorkspaceToFusebase,
  toGateNote,
  toGateWorkspace,
} from "./gate-bridge.js";
import { apiPath } from "./url-path.js";
import { cachePath, appendApiLog, atomicWrite } from "./runtime-data.js";
import { parseAgentStream } from "./agent-stream.js";
import { publicErrorMessage, redactDiagnosticUrl, redactUpstreamDetail } from "./error-redaction.js";
import { randomId, LOWER_ALPHANUMERIC } from "./ids.js";
import type { ContentBlock } from "./content-schema.js";

/** Column keys are 8-char nanoid-style ids that may include "_" and "-". */
const COLUMN_KEY_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";
import { FusebaseApiError, isSafeToRetryElsewhere, wsWriteNeverSent } from "./write-safety.js";

/** The CLI resolves the tenant on demand. Consumers with a preconfigured client can return it directly. */
export type ClientProvider = (profile?: string, options?: {
  probe?: boolean;
  /** Pin a gateway before verification so an outage cannot change the requested destination. */
  requireGateway?: Gateway | "default";
}) => FusebaseClient | Promise<FusebaseClient>;

export interface FusebaseConfig {
  host: string;
  orgId: string;
  cookie?: string;
  token?: string;
  gateToken?: string;
  dashboardsToken?: string;
  gateBridge?: FusebaseGateBridge;
  autoRefresh?: boolean;
  profile?: string;
  proxyRelayUrl?: string; // Local HTTP CONNECT relay for standalone clients
  proxyDispatcher?: ProxyAgent; // Process-owned shared relay connection pool
}

interface PageListOptions {
  rootId?: string;
  offset?: number;
  limit?: number;
  type?: "note" | "folder";
  orderBy?: string;
  orderDir?: "ASC" | "DESC";
}

import type {
  FusebaseTask,
  FusebaseComment,
  FusebaseWorkspace,
  FusebaseNote,
  FusebaseFolder,
  FusebaseAttachment,
  FusebaseFile,
  FusebaseMember,
  FusebaseOrgMember,
  FusebaseLabel,
  FusebaseTag,
  FusebaseTaskSearchResult,
  FusebaseCommentThread,
  FusebaseTaskListsResponse,
  FusebaseCreateTaskPayload,
  FusebaseAgent,
  FusebaseMentionEntity,
  FusebaseMentionDirectory,
  FusebaseNavMenuItem,
  FusebaseActivityItem,
  FusebaseTaskUsage,
  FusebaseWorkspaceDetail,
  FusebaseWorkspaceInfo,
  FusebaseWorkspaceEmail,
  FusebaseOrgPermissions,
  FusebaseOrgLimits,
  FusebaseUsageSummary,
  FusebaseOrgFeature,
  FusebasePortal,
  FusebasePortalPage,
  FusebaseDatabaseViewData,
  DashboardViewColumn,
  BatchPutDashboardRow,
  DatabaseAliasResolution,
  IsolatedStore,
  IsolatedStoreSqlResult,
  IsolatedStoreMigrationResult,
  NotesListResponse,
  RecentNotesResponse,
  OrgUsageResponse,
} from "./types.js";

/** Default timeouts (ms) */
const TIMEOUT_GET = 10_000;
const withViewLock = keyedWriteLock();
const TIMEOUT_WRITE = 20_000;
/** Attachment downloads can be large; allow longer than a normal GET. */
const TIMEOUT_DOWNLOAD = 120_000;
/** RequestInit plus client options. */
type RequestOptions = RequestInit & {
  /** Override the default timeout (10 s for reads and 20 s for writes). */
  timeoutMs?: number;
  /** "text": return the body as-is without JSON/HTML checks. */
  responseType?: "json" | "text";
};

/** One cookie refresh at a time per host+profile (COR-5). */
const refreshesInFlight = new Map<string, Promise<boolean>>();

/**
 * The parent id to send when moving a page (COR-27). Top-level pages live in the built-in
 * "default" (Unsorted) folder; FuseBase accepts a move to "root" but silently leaves the page
 * where it was.
 */
export function moveDestination(folderId?: string): string {
  return !folderId || folderId === "root" ? "default" : folderId;
}

/** Plain text of a Quill Delta (a JSON string or an ops array); non-text inserts are skipped. */
export function deltaToPlainText(delta: unknown): string {
  let ops: unknown = delta;
  if (typeof delta === "string") {
    try {
      ops = JSON.parse(delta);
    } catch {
      return delta;
    }
  }
  const entries = ops && typeof ops === "object" && "ops" in ops ? ops.ops : ops;
  const list: unknown[] = Array.isArray(entries) ? entries : [];
  return list
    .map(op => op && typeof op === "object" && "insert" in op && typeof op.insert === "string" ? op.insert : "")
    .join("")
    .replace(/\n$/, "");
}

/**
 * From a JSON object cut off part-way, keep the top-level fields that arrived complete:
 * cut at the last top-level comma and close the object. Returns null if nothing survives.
 */
export function completeTopLevelFields(text: string): Record<string, unknown> | null {
  const cuts: number[] = [];
  let depth = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === "{" || ch === "[") depth++;
    else if (ch === "}" || ch === "]") depth--;
    else if (ch === "," && depth === 1) cuts.push(i);
  }
  for (const cut of cuts.reverse()) {
    try {
      const parsed = JSON.parse(text.slice(0, cut) + "}");
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {
      // try an earlier cut
    }
  }
  return null;
}

export class AutomationSessionRequiredError extends Error {
  constructor() { super("Automations require a web session. Sign in with fusebase-auth."); }
}

export class FusebaseClient {
  private baseUrl: string;
  private orgId: string;
  private cookie: string;
  private token?: string;
  private gateToken?: string;
  private dashboardsToken?: string;
  public gateBridge?: FusebaseGateBridge;
  readonly host: string;
  private autoRefresh: boolean;
  private profile?: string;
  private sessionId: string;
  private proxyDispatcher?: ProxyAgent;
  private automationAuth?: { token: string; projectId: string };

  public getCookie(): string {
    return this.cookie;
  }

  get organizationId(): string { return this.orgId; }
  get activeProfile(): string { return this.profile ?? "default"; }

  public getTokens(): { token?: string; gateToken?: string; dashboardsToken?: string } {
    return {
      token: this.token,
      gateToken: this.gateToken,
      dashboardsToken: this.dashboardsToken,
    };
  }

  constructor(config: FusebaseConfig) {
    this.host = config.host;
    this.baseUrl = `https://${config.host}`;
    this.orgId = config.orgId;
    this.cookie = config.cookie || "";
    this.token = config.token;
    this.gateToken = config.gateToken;
    this.dashboardsToken = config.dashboardsToken;
    this.gateBridge = config.gateBridge;
    this.autoRefresh = config.autoRefresh ?? true;
    this.profile = config.profile;
    this.sessionId = crypto.randomUUID().replace(/-/g, "");
    this.proxyDispatcher = config.proxyDispatcher ?? (config.proxyRelayUrl ? new ProxyAgent(config.proxyRelayUrl) : undefined);
  }

  /** Ensure ActivePieces automation auth token and projectId are resolved */
  async ensureAutomationAuth(): Promise<{ token: string; projectId: string }> {
    if (this.automationAuth) return this.automationAuth;
    if (!this.cookie) throw new AutomationSessionRequiredError();
    if (!this.host || !this.orgId) throw new Error("Set FUSEBASE_HOST and FUSEBASE_ORG_ID before using automations.");
    const sessionId = this.cookie.match(/(?:^|;\s*)eversessionid=([^;]+)/)?.[1]?.trim() || this.sessionId;
    // Send only the web session during bootstrap. Never cache a partially initialized pair.
    const res = await dispatchWebRequest(this.host, () => fetch(`${this.baseUrl}/automation/api/v1/authentication/fusebase-auth`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: this.cookie },
      body: JSON.stringify({ sessionId }),
      signal: requestTimeout(TIMEOUT_GET),
      ...(this.proxyDispatcher ? { dispatcher: this.proxyDispatcher } : {}),
    } as RequestInit));
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      const advice = res.status === 429 || res.status >= 500
        ? "Automation service temporarily unavailable. Retry later. No automation action was sent."
        : "Check the web session and automation permissions.";
      throw new Error(`Automation sign-in failed (HTTP ${res.status}). ${advice}`);
    }
    const text = await readBoundedText(res, 1024 * 1024);
    let value: unknown;
    try { value = JSON.parse(text); } catch { throw new Error("Automation sign-in returned invalid JSON. Check the web session."); }
    const parsed = z.object({ token: z.string().trim().min(1), projectId: z.string().trim().min(1) }).safeParse(value);
    if (!parsed.success) throw new Error("Automation sign-in did not return both a token and a project ID. Check automation access.");
    this.automationAuth = parsed.data;
    return parsed.data;
  }

  private get headers(): Record<string, string> {
    const h: Record<string, string> = {
      accept: "application/json, text/plain, */*",
      "content-type": "application/json",
    };
    if (this.cookie) {
      h["cookie"] = this.cookie;
    }
    const token = this.gateToken || this.token;
    if (token) {
      h["authorization"] = `Bearer ${token}`;
    }
    return h;
  }

  // ─── HTTP Layer ───────────────────────────────────────────────

  /**
   * Send a request with the shared auth, proxy, timeout, rate-limit, refresh and logging
   * behaviour, and return the successful Response (COR-4: every call goes through here).
   * Throws FusebaseApiError for non-2xx responses.
   */
  private async send(path: string, options: RequestOptions = {}): Promise<Response> {
    if (!this.host || !this.orgId) throw new Error("This operation needs a web tenant. Set FUSEBASE_HOST and FUSEBASE_ORG_ID.");
    checkCancelled();

    const url = `${this.baseUrl}${path}`;
    const method = (options.method || "GET").toUpperCase();
    const startTime = Date.now();
    const timeout = options.timeoutMs ?? (method === "GET" ? TIMEOUT_GET : TIMEOUT_WRITE);
    const isAutomation = path.startsWith("/automation/") && !path.includes("/authentication/fusebase-auth");

    // For automation endpoints, resolve bearer token and projectId
    let automation = isAutomation ? await this.ensureAutomationAuth() : undefined;

    const buildHeaders = (): Record<string, string> => {
      const h: Record<string, string> = {
        ...this.headers,
        ...((options.headers as Record<string, string>) || {}),
      };
      if (method === "DELETE" && !options.body) delete h["content-type"];
      // Let fetch set the multipart boundary for form uploads.
      if (options.body instanceof FormData) delete h["content-type"];
      if (isAutomation) {
        const match = this.cookie ? this.cookie.match(/eversessionid=([^;]+)/) : null;
        if (match && match[1]) h["FBS-Session-ID"] = match[1].trim();
        // Automation endpoints use their own JWT. Drop the generic Gate/API token header,
        // otherwise fetch merges both into "Bearer a, Bearer b" and the call gets 401 (COR-5).
        delete h["authorization"];
        if (automation) h["Authorization"] = `Bearer ${automation.token}`;
      }
      return h;
    };

    let sentCookie = this.cookie;
    const doFetch = () => dispatchWebRequest(this.host, () => {
      const { timeoutMs: _timeoutMs, responseType: _responseType, ...init } = options;
      reportProgress("Contacting the FuseBase web API");
      sentCookie = this.cookie;
      return fetch(url, {
        ...init,
        headers: buildHeaders(),
        signal: requestTimeout(timeout, options.signal),
        ...(this.proxyDispatcher ? { dispatcher: this.proxyDispatcher } : {}),
      } as RequestInit);
    });

    let res = await doFetch();

    // An expired session is sometimes answered with a redirect to the login page (COR-8).
    checkCancelled();
    const isLoginRedirect = (r: Response) => r.redirected && /\/(auth|login|signin)\b/i.test(r.url);

    if (isAutomation && res.status === 401) {
      // Retry only an explicit rejection, and never carry a pending write into a different project.
      await res.body?.cancel().catch(() => {});
      if (this.automationAuth === automation) this.automationAuth = undefined;
      const renewed = await this.ensureAutomationAuth();
      if (renewed.projectId !== automation?.projectId) throw new Error("The active automation project changed. Verify the project before retrying.");
      automation = renewed;
      res = await doFetch();
    } else if (!isAutomation && (res.status === 401 || isLoginRedirect(res)) && this.autoRefresh && this.cookie) {
      console.error(`[client] Got ${res.status}${isLoginRedirect(res) ? " (login redirect)" : ""} — attempting cookie refresh...`);
      if (await this.refreshAuthShared(sentCookie)) {
        await res.body?.cancel().catch(() => {});
        res = await doFetch();
      }
    }

    const elapsed = Date.now() - startTime;
    if (isLoginRedirect(res)) {
      await res.body?.cancel().catch(() => {});
      this.logApiCall(method, path, 401, elapsed, 0, false);
      throw new FusebaseApiError(
        `Fusebase API error: 401 session expired (redirected to the login page) — ${redactDiagnosticUrl(url)}`,
        401,
        url,
        "",
      );
    }
    if (!res.ok) {
      const text = await readBoundedText(res, 64 * 1024).catch(() => "Response details unavailable.");
      this.logApiCall(method, path, res.status, elapsed, text.length, false);
      const hint = (res.status === 401 || res.status === 403) && !this.cookie
        ? " Check the tool's connection with search_tools. For web-only operations sign in with fusebase-auth."
        : res.status === 429 || res.status === 503 ? retryHint(res.headers) : "";
      throw new FusebaseApiError(
        `Fusebase API error: ${res.status} ${redactUpstreamDetail(res.statusText)} — ${redactDiagnosticUrl(url)}${hint}\n${redactUpstreamDetail(text)}`,
        res.status,
        url,
        text,
      );
    }
    this.logApiCall(method, path, res.status, elapsed, Number(res.headers.get("content-length") ?? 0), true);
    return res;
  }

  private async request<T>(path: string, options: RequestOptions = {}): Promise<T> {
    return webResponse<T>(await this.send(path, options), options.responseType === "text");
  }

  /**
   * Refresh the session cookie once per host+profile, even when many requests hit 401 at
   * the same time (COR-5). Clients that didn't run the refresh reload the saved cookie.
   */
  private async refreshAuthShared(rejected = this.cookie): Promise<boolean> {
    if (this.cookie !== rejected) return true;
    const key = JSON.stringify([this.host.toLowerCase().replace(/\.$/, ""), this.orgId, this.profile ?? "default"]);
    let pending = refreshesInFlight.get(key);
    const ownsRefresh = !pending;
    if (!pending) {
      checkCancelled();
      // A different client may already have replaced the rejected cookie.
      pending = sharedOperation(() => this.refreshAuth(false, rejected)).finally(() => refreshesInFlight.delete(key));
      refreshesInFlight.set(key, pending);
    }
    const ok = await pending;
    return ok && (ownsRefresh || this.cookie !== rejected || await this.reloadCookie(rejected));
  }

  private async reloadCookie(rejected?: string): Promise<boolean> {
    const { loadEncryptedCookie, isEncryptedCookieFresh } = await import("./crypto.js");
    const stored = loadEncryptedCookie(this.profile);
    if (!stored?.cookie || stored.cookie === rejected || !stored.meta?.host ||
        !sameTenantHost(stored.meta.host, this.host) || !isEncryptedCookieFresh(this.profile, stored)) return false;
    this.updateCookie(stored.cookie);
    return true;
  }

  // ─── Logging ──────────────────────────────────────────────────

  private logApiCall(
    method: string,
    apiPath: string,
    status: number,
    elapsedMs: number,
    responseSize: number,
    success: boolean,
  ): void {
    try {
      const entry = JSON.stringify({
        ts: new Date().toISOString(),
        method,
        path: redactDiagnosticUrl(apiPath).substring(0, 150),
        status,
        ms: elapsedMs,
        bytes: responseSize,
        ok: success,
      });
      appendApiLog(entry);
    } catch {
      // Logging should never crash the server
    }
  }

  // ─── Cache ────────────────────────────────────────────────────

  /** Keep title and folder refreshes independent and accept arbitrary workspace identifiers. */
  private updateDirectoryCache(
    refresh: (workspaces: Record<string, Record<string, unknown>>, cache: Record<string, unknown>) => void,
  ): void {
    try {
      const file = cachePath(this.host, this.orgId, this.profile);
      const cache: Record<string, unknown> = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
      const workspaces = Object.assign(Object.create(null), cache.workspaces);
      refresh(workspaces, cache);
      atomicWrite(file, JSON.stringify({ ...cache, orgId: this.orgId, host: this.host, workspaces }, null, 2));
    } catch {
      // A missing or unwritable cache must not prevent a successful API response.
    }
  }

  private updateWorkspaceCache(workspaces: FusebaseWorkspace[]): void {
    this.updateDirectoryCache((byId, cache) => {
      cache.lastUpdated = new Date().toISOString();
      for (const { workspaceId, title, color } of workspaces) {
        byId[workspaceId] = { ...byId[workspaceId], title, color };
      }
    });
  }

  private updateFolderCache(workspaceId: string, folders: FusebaseFolder[]): void {
    this.updateDirectoryCache((byId) => {
      byId[workspaceId] = {
        ...byId[workspaceId],
        folders: folders.map(({ id, name, parentId }) => ({ id: id.replace("notesFolder#", ""), name, parentId })),
        foldersUpdated: new Date().toISOString(),
      };
    });
  }

  // ─── Auth ─────────────────────────────────────────────────────

  /** Update the cookie string at runtime */
  updateCookie(cookie: string): void {
    this.automationAuth = undefined;
    this.cookie = cookie;
    console.error(
      `[client] Cookie updated (${cookie.length} chars)`,
    );
  }

  /**
   * Refresh authentication cookies via Playwright.
   * First checks if stored cookies are still fresh (skips Playwright if so).
   * A visible sign-in window requires an explicit interactive refresh.
   */
  async refreshAuth(forceFresh = false, rejected?: string): Promise<boolean> {
    // Check if stored cookies are still fresh before launching a browser
    if (!forceFresh) {
      try {
        if (await this.reloadCookie(rejected)) return true;
      } catch { /* crypto unavailable */ }
    }

    try {
      const authModule = await import("./auth.js");
      const newCookie = await authModule.refreshCookies({
        host: this.host,
        headless: true, // try headless first (reuse stored session)
        profile: this.profile,
      });
      if (newCookie && newCookie !== rejected) {
        // refreshCookies already persisted the cookie with its tenant and expiry metadata.
        this.updateCookie(newCookie);
        return true;
      }
    } catch (error) {
      console.error(
        "[client] Headless auth refresh failed:",
        publicErrorMessage(error),
      );
    }
    return false;
  }

  /**
   * Manually trigger auth refresh (used by the refresh_auth MCP tool).
   * This runs in headed mode so the user can log in if needed.
   */
  async refreshAuthInteractive(): Promise<boolean> {
    try {
      const authModule = await import("./auth.js");
      const newCookie = await authModule.refreshCookies({
        host: this.host,
        headless: false,
        profile: this.profile,
      });
      if (newCookie && newCookie.length > 0) {
        this.updateCookie(newCookie);
        return true;
      }
    } catch (error) {
      console.error(
        "[client] Interactive auth refresh failed:",
        publicErrorMessage(error),
      );
    }
    return false;
  }

  // ─── Workspaces ───────────────────────────────────────────────

  /** Only use the web session. The health probe must never fall back to another route. */
  async listWebWorkspaces(): Promise<FusebaseWorkspace[]> {
    if (!this.cookie) throw new Error("No web session cookie configured.");
    const workspaces = await this.request<FusebaseWorkspace[]>(
      `/gwapi2/ft%3Atasks/workspace-infos?orgId=${encodeURIComponent(this.orgId)}`,
    );
    return checkWorkspaces(workspaces, this.orgId);
  }

  /** List all workspaces in the organization */
  async listWorkspaces(): Promise<FusebaseWorkspace[]> {
    if (this.cookie) {
      try {
        const workspaces = await this.listWebWorkspaces();
        this.updateWorkspaceCache(workspaces);
        return workspaces;
      } catch (err) {
        if (err instanceof ListingError || !this.gateBridge?.hasGate) throw err;
        console.warn(`[client] Web API listWorkspaces failed (${publicErrorMessage(err)}), falling back to Gate bridge...`);
      }
    }
    if (this.gateBridge?.hasGate) {
      try {
        const res = await this.gateBridge.toolCall("listWorkspaces", {});
        const workspaces = gateList(res, "workspaces", "listWorkspaces").map(value => {
          const workspace = toGateWorkspace(value);
          if (!workspace) throw new ListingError("Gate returned an invalid workspace. Refresh the list.");
          return gateWorkspaceToFusebase(workspace, this.orgId);
        });
        checkWorkspaces(workspaces, this.orgId);
        this.updateWorkspaceCache(workspaces);
        return workspaces;
      } catch (err) {
        console.error(`[client] Gate fallback listWorkspaces failed: ${publicErrorMessage(err)}`);
        throw err;
      }
    }
    throw new Error("No authentication configured (neither session cookie nor Gate token).");
  }

  // ─── Pages (Notes) ────────────────────────────────────────────

  private async listWebNotes(workspaceId: string, options: PageListOptions, seen?: Set<string>): Promise<NotesListResponse> {
    const { type = "note", orderBy = "createdAt", orderDir = "ASC", offset = 0, limit = 100 } = options;
    const filter = encodeURIComponent(JSON.stringify({ type, is_portal_share: false }));
    const range = encodeURIComponent(JSON.stringify({ offset, limit }));
    const order = encodeURIComponent(JSON.stringify([orderBy, orderDir]));
    const batch = await this.request<NotesListResponse>(
      apiPath`/v2/api/workspaces/${workspaceId}/notes` +
        `?filter=${filter}&range=${range}&rootId=${encodeURIComponent(options.rootId || "root")}&order=${order}`,
    );
    return checkPageWindow(batch, workspaceId, offset, limit, seen);
  }

  /** Keyword search uses the Gate index. The web route explicitly reports a bounded title scan. */
  async searchPages(workspaceId: string, options: PageSearch) {
    const { query, folderId, limit, offset } = options;
    const match = options.match ?? (this.gateBridge?.hasGate ? "text" : "title");
    if (match !== "title") {
      if (!this.gateBridge?.hasGate) throw new Error("Full-text and tag search require a Gate token. With a session cookie, set match to 'title'.");
      return searchGatePages(this.gateBridge, workspaceId, options);
    }
    if (!this.cookie) throw new Error("Title-only search requires a session cookie. Use match='text' with a Gate token.");
    const term = query.toLowerCase();
    const seen = new Set<string>();
    const pages = [];
    let cursor = offset;
    let total = 0;
    // Count source records, not hits. Sparse searches should never scan an entire large tenant in one request.
    for (let batch = 0; batch < 5; batch++) {
      const result = await this.listWebNotes(workspaceId, { rootId: folderId === "default" ? "root" : folderId, offset: cursor, limit: 100 }, seen);
      total = result.total;
      for (const item of result.items) {
        cursor++;
        if (folderId === "default" && item.parentId !== "default") continue;
        if (!item.title?.toLowerCase().includes(term)) continue;
        pages.push({ id: item.globalId, workspaceId, title: item.title, parentId: item.parentId, ...pageVersion(item.contentVersion),
          createdAt: isoSeconds(item.createdAt), updatedAt: isoSeconds(item.updatedAt) });
        if (pages.length === limit) break;
      }
      if (pages.length === limit || cursor >= total) break;
    }
    return { match, pages, scanned: cursor - offset, nextOffset: cursor < total ? cursor : null };
  }

  /** List pages in a workspace, optionally filtered by folder. */
  async listPages(workspaceId: string, options: PageListOptions = {}): Promise<NotesListResponse> {
    if (this.cookie) {
      try {
        if (options.rootId !== "default") return await this.listWebNotes(workspaceId, options);
        // The default-folder index can retain moved notes. Filter the authoritative
        // workspace listing before pagination and keep only the requested window.
        const items: FusebaseNote[] = [];
        const start = options.offset ?? 0;
        const end = start + (options.limit ?? 100);
        let total = 0;
        let cursor = 0;
        const seen = new Set<string>();
        for (;;) {
          const batch = await this.listWebNotes(workspaceId, { ...options, rootId: "root", offset: cursor, limit: 100 }, seen);
          for (const item of batch.items) {
            if (item.parentId !== "default") continue;
            if (total >= start && total < end) items.push(item);
            total++;
          }
          cursor += batch.items.length;
          if (cursor >= batch.total) break;
        }
        return { items, total };
      } catch (err) {
        if (err instanceof ListingError || !this.gateBridge?.hasGate) throw err;
        console.warn(`[client] Web API listPages failed (${publicErrorMessage(err)}), falling back to Gate bridge...`);
      }
    }
    if (this.gateBridge?.hasGate) {
      try {
        // Gate lists one folder at a time (`parentId`, default: the top-level `default` folder).
        // It has no workspace-wide listing, so "root" lists the top level only.
        const parentId = options?.rootId && options.rootId !== "root" ? options.rootId : undefined;
        const res = await this.gateBridge.toolCall("listWorkspaceNotes", { workspaceId, ...(parentId ? { parentId } : {}) });
        // Gate has no paging, so apply offset/limit here.
        const notes = checkedGateNotes(res, workspaceId, parentId || "default")
          .map(n => gateNoteToFusebase(n, workspaceId));
        const offset = options?.offset ?? 0;
        const limit = options?.limit ?? 100;
        return { items: notes.slice(offset, offset + limit), total: notes.length, scope: "folder", folderId: parentId || "default" };
      } catch (err) {
        console.error(`[client] Gate fallback listPages failed: ${publicErrorMessage(err)}`);
        throw err;
      }
    }
    throw new Error("No authentication configured (neither session cookie nor Gate token).");
  }

  /** Get a specific page's metadata */
  async getPage(workspaceId: string, noteId: string): Promise<FusebaseNote> {
    if (this.cookie) {
      try {
        const page = await this.request<FusebaseNote>(
          apiPath`/v2/api/web-editor/space/${workspaceId}/note/${noteId}`,
        );
        checkPageEntries([page], workspaceId);
        if (page.globalId !== noteId) throw new ListingError("Web API returned a different page. Check the requested ID.");
        return page;
      } catch (err) {
        if (err instanceof ListingError || !this.gateBridge?.hasGate) throw err;
        console.warn(`[client] Web API getPage failed (${publicErrorMessage(err)}), falling back to Gate bridge...`);
      }
    }
    if (this.gateBridge?.hasGate) {
      try {
        const res = await this.gateBridge.toolCall("getWorkspaceNote", { workspaceId, noteId });
        verifyNoteWorkspace(res, workspaceId);
        const note = toGateNote(gateItem(res, "note"));
        if (!note || note.globalId !== noteId) throw new Error(`Gate getWorkspaceNote returned no note for ${noteId}`);
        return gateNoteToFusebase(note, workspaceId);
      } catch (err) {
        console.error(`[client] Gate fallback getPage failed: ${publicErrorMessage(err)}`);
        throw err;
      }
    }
    throw new Error("No authentication configured (neither session cookie nor Gate token).");
  }

  /** Get recent pages in a workspace */
  async getRecentPages(
    workspaceId: string,
    limit = 10,
  ): Promise<RecentNotesResponse> {
    const result = await this.request<{ notes: FusebaseNote[]; count: number | string }>(
      apiPath`/v2/api/web-editor/notes/recent/${workspaceId}` +
        `?count=1&type=note&limit=${encodeURIComponent(limit)}&offset=0`,
    );
    // Recent notes can carry the total as a decimal string, unlike the regular page list.
    const count = typeof result?.count === "string" && /^\d+$/.test(result.count) ? Number(result.count) : result?.count;
    if (!Array.isArray(result?.notes) || typeof count !== "number" || !Number.isSafeInteger(count) ||
        count < result.notes.length || result.notes.length > limit) {
      throw new ListingError("Invalid recent pages response.");
    }
    checkPageEntries(result.notes, workspaceId);
    return { notes: result.notes, count };
  }

  /** Create a new page */
  async createPage(
    workspaceId: string,
    title: string,
    parentId = "default",
  ): Promise<FusebaseNote> {
    if (this.cookie) {
      try {
        const noteId = this.generateId();
        const page = await this.request<FusebaseNote>("/v2/api/web-editor/notes/create", {
          method: "POST",
          body: JSON.stringify({
            workspaceId,
            noteId,
            note: {
              textVersion: 2,
              title,
              parentId,
              is_portal_share: false,
            },
          }),
        });
        createdPageId(page, workspaceId);
        return page;
      } catch (err) {
        // Only retry through Gate if the web API provably did not create the page.
        if (!this.gateBridge?.hasGate || !isSafeToRetryElsewhere(err)) throw err;
        console.warn(`[client] Web API createPage failed (${publicErrorMessage(err)}), falling back to Gate bridge...`);
      }
    }
    if (this.gateBridge?.hasGate) {
      try {
        const res = await this.gateBridge.toolCall("createWorkspaceNote", {
          workspaceId,
          body: {
            title,
            parentId: parentId || "default",
          },
        });
        verifyNoteWorkspace(res, workspaceId);
        const note = toGateNote(gateItem(res, "note"));
        if (!note) throw new Error("Gate createWorkspaceNote returned no note id. Inspect the destination before retrying.");
        return gateNoteToFusebase(note, workspaceId);
      } catch (err) {
        console.error(`[client] Gate fallback createPage failed: ${publicErrorMessage(err)}`);
        throw err;
      }
    }
    throw new Error("No authentication configured (neither session cookie nor Gate token).");
  }

  /** Create a new folder */
  async createFolder(
    workspaceId: string,
    title: string,
    parentId?: string,
  ): Promise<FusebaseNote> {
    if (this.cookie) {
      try {
        const noteId = this.generateId();
        const effectiveParentId = !parentId || parentId === "default" || parentId === "root" ? "" : parentId;
        return await this.request<FusebaseNote>("/v2/api/web-editor/notes/create", {
          method: "POST",
          body: JSON.stringify({
            workspaceId,
            noteId,
            note: {
              textVersion: 2,
              title,
              parentId: effectiveParentId,
              type: "folder",
              is_portal_share: false,
            },
          }),
        });
      } catch (err) {
        // Only retry through Gate if the web API provably did not create the folder.
        if (!this.gateBridge?.hasGate || !isSafeToRetryElsewhere(err)) throw err;
        console.warn(`[client] Web API createFolder failed (${publicErrorMessage(err)}), falling back to Gate bridge...`);
      }
    }
    if (this.gateBridge?.hasGate) {
      try {
        const res = await this.gateBridge.toolCall("createWorkspaceNoteFolder", {
          workspaceId,
          body: {
            title,
            parentId: parentId || "default",
          },
        });
        verifyNoteWorkspace(res, workspaceId, "folder");
        const folder = toGateNote(gateItem(res, "folder"));
        if (!folder) throw new Error("Gate createWorkspaceNoteFolder returned no folder id. Inspect the destination before retrying.");
        return gateNoteToFusebase(folder, workspaceId, "folder");
      } catch (err) {
        console.error(`[client] Gate fallback createFolder failed: ${publicErrorMessage(err)}`);
        throw err;
      }
    }
    throw new Error("No authentication configured (neither session cookie nor Gate token).");
  }

  /** Update page/folder properties (rename, move, etc.) */
  async upsertPage(
    workspaceId: string,
    noteId: string,
    updates: { title?: string; parentId?: string },
  ): Promise<unknown> {
    return this.request<unknown>(
      apiPath`/v2/api/workspaces/${workspaceId}/notes/${noteId}/upsert`,
      {
        method: "POST",
        body: JSON.stringify({ note: updates }),
      },
    );
  }

  /**
   * Move a page to a different folder or workspace.
   * Endpoint: POST /v2/api/workspaces/{workspaceId}/notes/{noteId}/move
   * Body: { workspaceId: targetWorkspaceId, parentId: folderId || "root" }
   */
  async movePage(
    workspaceId: string,
    noteId: string,
    options: {
      targetWorkspaceId?: string;
      folderId?: string;
      parentId?: string;
    } = {},
  ): Promise<{ id: string }> {
    const targetWorkspace = options.targetWorkspaceId || workspaceId;
    const parent = moveDestination(options.folderId || options.parentId);
    return this.request<{ id: string }>(
      apiPath`/v2/api/workspaces/${workspaceId}/notes/${noteId}/move`,
      {
        method: "POST",
        body: JSON.stringify({
          workspaceId: targetWorkspace,
          parentId: parent,
        }),
      },
    );
  }

  /**
   * Move a page and return its id afterwards (COR-26). FuseBase runs the move as a background
   * operation that can recreate the page under a NEW id in the destination; the old id then
   * returns "Note not found". The new id is found in the destination by title and creation time.
   */
  async movePageAndResolve(
    workspaceId: string,
    noteId: string,
    options: TransferOptions = {},
    wait: { attempts?: number; delayMs?: number } = {},
  ): Promise<{ pageId: string; previousPageId: string; idChanged: boolean; operationId?: string; destinationWorkspaceId?: string; destinationFolderId?: string | null }> {
    if ((!this.cookie || options.previewVersion) && this.gateBridge?.hasGate) {
      return transferNote(this.gateBridge, this.orgId, "move", workspaceId, noteId, options);
    }
    if (options.previewVersion) throw new Error("A confirmed private-space move requires a Gate token.");
    const before = await this.getPage(workspaceId, noteId);
    const startedSec = Math.floor(Date.now() / 1000) - 5; // allow for clock skew
    const res = await this.movePage(workspaceId, noteId, options);
    const targetWorkspace = options.targetWorkspaceId || workspaceId;
    const folder = moveDestination(options.folderId);
    const attempts = wait.attempts ?? 10;
    for (let i = 0; i < attempts; i++) {
      reportProgress("Checking the page move destination");
      await waitForRequest(wait.delayMs ?? 1000);
      // Same id, now in the destination folder: the page was moved in place.
      try {
        const page = await this.getPage(targetWorkspace, noteId);
        if (page.parentId === folder) return { pageId: noteId, previousPageId: noteId, idChanged: false, operationId: res.id };
      } catch {
        // gone under the old id: look for the recreated page
      }
      const listed = await this.listPages(targetWorkspace, { rootId: folder, limit: 500, orderBy: "createdAt", orderDir: "DESC" }).catch(() => undefined);
      const matches = (listed?.items ?? []).filter(
        (p) => p.globalId !== noteId && p.title === before.title && (p.createdAt ?? 0) >= startedSec,
      );
      if (matches.length > 1) {
        throw new Error(`Move accepted (operation ${res.id ?? "?"}). Multiple destination pages match. Check list_pages before selecting an ID or retrying.`);
      }
      const [match] = matches;
      if (match) return { pageId: match.globalId, previousPageId: noteId, idChanged: true, operationId: res.id };
    }
    throw new Error(
      `FuseBase accepted the move of page ${noteId} (operation ${res.id ?? "?"}), but the page wasn't found in the destination afterwards (neither under its old id nor as a new page titled "${before.title}"). Check with list_pages.`,
    );
  }

  // ─── Folders ──────────────────────────────────────────────────

  /** List folders in a workspace */
  async listFolders(workspaceId: string): Promise<FusebaseFolder[]> {
    if (this.cookie) {
      try {
        const folders = await this.request<FusebaseFolder[]>(
          `/gwapi2/ft:notes/menu?workspace=${encodeURIComponent(workspaceId)}&depth=-1&type=folder&orderBy=title&orderDirection=ASC`,
        );
        this.updateFolderCache(workspaceId, folders);
        return folders;
      } catch (err) {
        if (!this.gateBridge?.hasGate) throw err;
        console.warn(`[client] Web API listFolders failed (${publicErrorMessage(err)}), falling back to Gate bridge...`);
      }
    }
    if (this.gateBridge?.hasGate) {
      try {
        const folders = gateFoldersToFusebase(await collectGateFolders(this.gateBridge, workspaceId));
        this.updateFolderCache(workspaceId, folders);
        return folders;
      } catch (err) {
        console.error(`[client] Gate fallback listFolders failed: ${publicErrorMessage(err)}`);
        throw err;
      }
    }
    throw new Error("No authentication configured (neither session cookie nor Gate token).");
  }

  // ─── Attachments & Files ──────────────────────────────────────

  /** Get attachments for a specific page */
  async getAttachments(
    workspaceId: string,
    noteId: string,
  ): Promise<FusebaseAttachment[]> {
    return this.request<FusebaseAttachment[]>(
      apiPath`/v2/api/web-editor/space/${workspaceId}/note/attachments/${noteId}`,
    );
  }

  /** List files in a workspace */
  async listFiles(
    workspaceId: string,
    limit = 25,
    offset = 0,
  ): Promise<FusebaseFile[]> {
    return this.request<FusebaseFile[]>(
      apiPath`/v2/api/workspaces/${workspaceId}/files` +
        `?showPortalFiles=true&limitSize=${encodeURIComponent(limit)}&limitFrom=${encodeURIComponent(offset)}&resetCache=true`,
    );
  }

  /**
   * Upload a file to FuseBase and associate it with a page.
   * Two-step process:
   * 1. POST multipart to /v3/api/web-editor/file/v2-upload → returns temp path
   * 2. POST JSON to /v2/api/web-editor/file/attachment → creates attachment record
   *
   * @returns Attachment metadata including globalId and src path
   */
  async uploadFile(
    workspaceId: string,
    noteId: string,
    fileContent: Buffer | Uint8Array,
    filename: string,
    mime: string,
    role: "attachment" | "inline" = "attachment",
  ): Promise<{
    attachmentId: string;
    src: string;
    displayName: string;
    mime: string;
  }> {
    // Step 1: Upload file to temp storage
    const formData = new FormData();
    const blob = new Blob([new Uint8Array(fileContent) as BlobPart], { type: mime });
    formData.append("file", blob, filename);

    const uploadResult = await this.request<{
      name: string;
      type: string;
      filename: string;
      size: number;
    }>("/v3/api/web-editor/file/v2-upload", { method: "POST", body: formData, timeoutMs: TIMEOUT_DOWNLOAD });

    if (typeof uploadResult?.name !== "string" || !uploadResult.name) {
      throw new Error("No temporary file identifier was returned. Attachment was not created.");
    }
    // Step 2: Associate the uploaded file with the page as an attachment
    const attachmentId = this.generateId();
    await this.request<unknown>("/v2/api/web-editor/file/attachment", {
      method: "POST",
      body: JSON.stringify({
        workspaceId,
        attachmentId,
        noteGlobalId: noteId,
        source: { tempStoredFileName: uploadResult.name },
        displayName: filename,
        mime,
        role,
      }),
    });

    return {
      attachmentId,
      src: apiPath`/box/attachment/${workspaceId}/${attachmentId}/${filename}`,
      displayName: filename,
      mime,
    };
  }

  /**
   * Download an attachment file from FuseBase.
   * GETs /box/attachment/{workspaceId}/{attachmentId}/{filename}
   *
   * @returns Object with base64 content, mime type, and size
   */
  async downloadAttachment(
    workspaceId: string,
    attachmentId: string,
    filename: string,
    options: DownloadOptions = {},
  ) {
    const res = await this.send(apiPath`/box/attachment/${workspaceId}/${attachmentId}/${filename}`, {
      timeoutMs: TIMEOUT_DOWNLOAD,
    });
    return receiveAttachment(res, options);
  }

  // ─── Tags & Labels ────────────────────────────────────────────

  /** Get tags for a workspace */
  async getTags(workspaceId: string): Promise<FusebaseTag> {
    if (!this.cookie && this.gateBridge?.hasGate) return listGateTags(this.gateBridge, workspaceId);
    return this.request<FusebaseTag>(
      apiPath`/v2/api/workspaces/${workspaceId}/tags`,
    );
  }

  /** Get tags for a specific page */
  async getPageTags(workspaceId: string, noteId: string): Promise<string[]> {
    return this.request<string[]>(
      apiPath`/v2/api/workspaces/${workspaceId}/notes/${noteId}/tags`,
    );
  }

  /** Change only the named tags. Never infer a complete tag set from search results. */
  async changePageTags(workspaceId: string, noteId: string, tags: string[], mode: "add" | "remove") {
    const requested = Array.from(new Set(tags.map(tag => tag.trim())));
    if (!requested.length || requested.some(tag => !tag || tag.length > 128)) throw new Error("Provide at least one nonblank tag of at most 128 characters.");
    const completed: string[] = [];
    for (const tag of requested) {
      try {
        if (!this.cookie && this.gateBridge?.hasGate) {
          await changeGateTag(this.gateBridge, this.orgId, workspaceId, noteId, mode, tag);
        } else if (mode === "add") {
          await this.request(apiPath`/v2/api/workspaces/${workspaceId}/notes/${noteId}/tags`, { method: "PUT", body: JSON.stringify({ tag }) });
        } else {
          await this.request(apiPath`/v2/api/workspaces/${workspaceId}/notes/${noteId}/tags/${tag}`, { method: "DELETE" });
        }
        completed.push(tag);
      } catch (error) {
        throw new Error(`Tag ${mode} stopped after ${completed.length} of ${requested.length} changes. Verify the current tags before retrying. ${publicErrorMessage(error)}`, { cause: error });
      }
    }
    return { pageId: noteId, mode, tags: completed };
  }

  /** Update tags for a specific page */
  async updatePageTags(
    workspaceId: string,
    noteId: string,
    tags: string[],
  ): Promise<{ added: string[]; removed: string[] }> {
    // The endpoint works one tag at a time (probed live, COR-22): PUT .../tags with
    // { tag } adds a tag and DELETE .../tags/{tag} removes one. Sending an array stored the
    // literal tag "undefined". Add missing tags before removing extras.
    if (!this.cookie && this.gateBridge?.hasGate) {
      throw new Error("Replacing all tags requires a web session to read the current set. With Gate choose mode='add' or mode='remove'.");
    }
    const desired = [...new Set(tags.map((t) => t.trim()).filter(Boolean))];
    const current = (await this.getNoteTags(workspaceId, noteId)) ?? [];
    const removed = current.filter((t) => !desired.includes(t));
    const added = desired.filter((t) => !current.includes(t));
    if (added.length) await this.changePageTags(workspaceId, noteId, added, "add");
    if (removed.length) await this.changePageTags(workspaceId, noteId, removed, "remove");
    return { added, removed };
  }

  /** Get labels for a workspace */
  async getLabels(workspaceId: string): Promise<FusebaseLabel[]> {
    return this.request<FusebaseLabel[]>(
      apiPath`/gwapi2/ft%3Aworkspaces/workspaces/${workspaceId}/labels`,
    );
  }

  // ─── Members ──────────────────────────────────────────────────

  /** Get workspace members */
  async getWorkspaceMembers(workspaceId: string): Promise<FusebaseMember[]> {
    return this.request<FusebaseMember[]>(
      apiPath`/v2/api/workspaces/${workspaceId}/members`,
    );
  }

  async memberDirectory(workspaceId?: string) {
    if (!this.cookie && this.gateBridge?.hasGate) {
      const directory = new GateDirectory(this.gateBridge, this.orgId);
      return workspaceId ? directory.members(workspaceId) : directory.users();
    }
    if (workspaceId) {
      const members = await this.getWorkspaceMembers(workspaceId);
      return members.map(m => ({ id: m.globalId, userId: m.userId, role: m.role, privileges: m.privileges }));
    }
    const members = await this.getOrgMembers();
    return members.map(m => ({ userId: m.userId, role: m.role, name: m.user?.displayName, email: m.user?.email }));
  }

  /** Get organization members */
  async getOrgMembers(): Promise<FusebaseOrgMember[]> {
    return this.request<FusebaseOrgMember[]>(
      apiPath`/v2/api/orgs/${this.orgId}/membersWithOwner`,
    );
  }

  /** Get user ID to role mappings across the organization */
  async getMemberRoles(orgId?: string): Promise<Array<{ userId: number; role: string }>> {
    const org = orgId || this.orgId;
    if (!this.cookie && this.gateBridge?.hasGate) {
      const users = await new GateDirectory(this.gateBridge, org).users();
      return users.map(({ userId, role }) => ({ userId, role }));
    }
    return this.request<Array<{ userId: number; role: string }>>(
      apiPath`/gwapi2/ft:org/orgs/${org}/member-roles`,
    );
  }

  /** Get granular v1 workspace member entities */
  async getWorkspaceMembersV1(workspaceId: string): Promise<unknown[]> {
    return this.request<unknown[]>(
      apiPath`/v1/workspaces/${workspaceId}/members`,
    );
  }

  // ─── Organization ─────────────────────────────────────────────

  /** Get organization usage stats */
  async getOrgUsage(): Promise<OrgUsageResponse> {
    return this.request<OrgUsageResponse>(
      apiPath`/v2/api/orgs/${this.orgId}/usage`,
    );
  }

  // ─── Tasks ────────────────────────────────────────────────────

  /**
   * Search tasks in a workspace. With `query`, tasks whose title contains it (case-insensitive)
   * are matched across all the workspace's tasks (up to 5,000), then offset/limit apply to the matches.
   */
  async searchTasks(
    workspaceId: string,
    options?: { noteId?: string; offset?: number; limit?: number; query?: string },
  ): Promise<FusebaseTaskSearchResult> {
    const query = options?.query?.trim().toLowerCase();
    if (query) {
      const { first, tasks } = await collectTaskPages(
        (offset, limit) => this.searchTasks(workspaceId, { noteId: options?.noteId, offset, limit }),
        (task: FusebaseTask) => String(task.globalId ?? task.id ?? ""),
      );
      const matches = tasks.filter(task => String(task.title ?? "").toLowerCase().includes(query));
      const offset = options?.offset ?? 0;
      const limit = options?.limit ?? 50;
      return { ...first, offset, limit: Math.min(offset + limit, matches.length), total: matches.length, tasks: matches.slice(offset, offset + limit) };
    }
    const opts = { offset: 0, limit: 50, ...options };
    const filters: Record<string, unknown> = {
      workspaceIds: [workspaceId],
    };
    if (opts.noteId) {
      filters.noteKeys = [`${workspaceId}#${opts.noteId}`];
    }
    return this.request<FusebaseTaskSearchResult>(
      `/gwapi2/ft%3Atasks/tasks/search`,
      {
        method: "POST",
        body: JSON.stringify({
          filters,
          offset: opts.offset,
          limit: opts.limit,
        }),
      },
    );
  }

  // ─── Comments ─────────────────────────────────────────────────

  /** Get comment threads for a page */
  async getCommentThreads(
    workspaceId: string,
    noteId: string,
  ): Promise<FusebaseCommentThread[]> {
    return this.request<FusebaseCommentThread[]>(
      apiPath`/gwapi2/svc:comment/workspaces/${workspaceId}/notes/${noteId}/threadsInfo`,
    );
  }

  /**
   * The comments in a thread, oldest first. Comment text is stored as a Quill Delta; it is
   * returned as plain text.
   */
  async getThreadComments(workspaceId: string, threadId: string): Promise<FusebaseComment[]> {
    const raw = await this.request<unknown>(
      `/gwapi2/ft:comments/comments?workspace=${encodeURIComponent(workspaceId)}&thread=${encodeURIComponent(threadId)}`,
    );
    const result = z.array(z.object({
      globalId: z.string().optional(), id: z.union([z.string(), z.number()]).optional(),
      threadId: z.string().optional(), userId: z.number().optional(), replyTo: z.string().nullish(),
      text: z.unknown(), createdAt: z.number().optional(), updatedAt: z.number().optional(),
    })).safeParse(raw);
    if (!result.success) throw new Error("Comments returned an invalid response. The thread may be incomplete.");
    const list = result.data;
    return list.map((c) => ({
      id: String(c.globalId ?? c.id ?? ""),
      threadId: String(c.threadId ?? threadId),
      userId: c.userId,
      replyTo: c.replyTo ?? null,
      text: deltaToPlainText(c.text),
      createdAt: c.createdAt,
      updatedAt: c.updatedAt,
    }));
  }

  /**
   * Create a new comment thread on a page block.
   * @param workspaceId - workspace containing the page
   * @param noteId - page (note) to comment on
   * @param text - plain text of the comment (auto-converted to Delta format)
   * @param targetId - optional block ID to anchor the comment to (e.g. "b164359351_1")
   */
  async postComment(
    workspaceId: string,
    noteId: string,
    text: string,
    targetId?: string,
  ): Promise<unknown> {
    const delta = JSON.stringify([{ insert: text + "\n" }]);
    const body: Record<string, unknown> = {
      target: "blot",
      targetId: targetId || "page",
      comment: { text: delta },
      attributes: { workspaceId, noteId },
    };
    return this.request<unknown>(
      `/gwapi2/ft:comments/threads?workspace=${encodeURIComponent(workspaceId)}`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    );
  }

  /**
   * Reply to an existing comment thread.
   * @param workspaceId - workspace ID
   * @param threadId - the thread ID to reply to (from getCommentThreads)
   * @param text - plain text of the reply (auto-converted to Delta format)
   */
  async replyToThread(
    workspaceId: string,
    threadId: string,
    text: string,
  ): Promise<unknown> {
    const delta = JSON.stringify([{ insert: text + "\n" }]);
    return this.request<unknown>(
      `/gwapi2/ft:comments/comments?workspace=${encodeURIComponent(workspaceId)}&thread=${encodeURIComponent(threadId)}`,
      {
        method: "POST",
        body: JSON.stringify({ text: delta }),
      },
    );
  }

  /**
   * Resolve (close) a comment thread.
   * @param workspaceId - workspace ID
   * @param threadId - the thread ID to resolve
   */
  async resolveThread(
    workspaceId: string,
    threadId: string,
  ): Promise<unknown> {
    return this.request<unknown>(
      apiPath`/gwapi2/ft:comments/threads/${threadId}`,
      {
        method: "PATCH",
        body: JSON.stringify({ workspaceId, resolved: true }),
      },
    );
  }

  // ─── Task Lists & Creation ────────────────────────────────────

  /** List task lists in a workspace, optionally filtered */
  async listTaskLists(
    workspaceId: string,
    options?: { taskListId?: string },
  ): Promise<FusebaseTaskListsResponse> {
    let path = apiPath`/gwapi2/ft%3Atasks/workspaces/${workspaceId}/taskLists`;
    if (options?.taskListId) {
      const filter = encodeURIComponent(
        JSON.stringify({ taskListId: [options.taskListId] }),
      );
      path += `?filter=${filter}&includeBoardColumns=true`;
    }
    return this.request<FusebaseTaskListsResponse>(path);
  }

  /** Create a task in a workspace */
  async createTask(
    workspaceId: string,
    task: FusebaseCreateTaskPayload & { globalId?: string },
  ): Promise<unknown> {
    const globalId =
      task.globalId ||
      randomId(26, LOWER_ALPHANUMERIC);
    const body = {
      task: {
        ...task,
        globalId,
      },
    };
    return this.request<unknown>(
      apiPath`/gwapi2/ft%3Atasks/workspaces/${workspaceId}/tasks` + "?addToOrder=false",
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    );
  }

  /** Update a task's properties */
  async updateTask(
    workspaceId: string,
    taskId: string,
    updates: Record<string, unknown>,
  ): Promise<unknown> {
    return this.request<unknown>(
      apiPath`/gwapi2/ft%3Atasks/workspaces/${workspaceId}/tasks/${taskId}`,
      {
        method: "POST",
        body: JSON.stringify({ task: updates }),
      },
    );
  }

  /** Delete a task */
  async deleteTask(workspaceId: string, taskId: string): Promise<void> {
    await this.request<void>(
      apiPath`/gwapi2/ft%3Atasks/workspaces/${workspaceId}/tasks/${taskId}`,
      { method: "DELETE" },
    );
  }

  /** Get task description/detail */
  async getTaskDescription(
    workspaceId: string,
    taskId: string,
  ): Promise<unknown> {
    return this.request<unknown>(
      apiPath`/gwapi2/ft%3Atasks/workspaces/${workspaceId}/taskDescriptions/${taskId}`,
    );
  }

  /** Get task summary and statistics across all accessible workspaces */
  async getTasksWorkspaceSummary(): Promise<unknown[]> {
    return this.request<unknown[]>(`/gwapi2/ft:tasks/workspace-infos`);
  }

  /** Get task time tracking estimates and tracked time records */
  async getTaskTimeTracking(
    workspaceId: string,
    taskId: string,
  ): Promise<unknown> {
    return this.request<unknown>(
      apiPath`/gwapi2/ft:tasks/workspaces/${workspaceId}/time/${taskId}`,
    );
  }

  // ─── Page Mutations ───────────────────────────────────────────

  /** Delete a page */
  async deletePage(workspaceId: string, noteId: string): Promise<void> {
    await this.request<void>(
      apiPath`/v2/api/workspaces/${workspaceId}/notes/${noteId}`,
      { method: "DELETE" },
    );
  }

  /** Update page content (write text tokens) */
  async updatePageContent(
    workspaceId: string,
    noteId: string,
    tokens: unknown[],
  ): Promise<unknown> {
    return this.request<unknown>(
      apiPath`/v4/api/workspaces/${workspaceId}/texts/${noteId}/tokens`,
      {
        method: "POST",
        body: JSON.stringify({ tokens }),
      },
    );
  }

  // ─── AI Agents ────────────────────────────────────────────────

  /** List AI agents for the org */
  async listAgents(): Promise<FusebaseAgent[]> {
    return this.request<FusebaseAgent[]>(
      apiPath`/v4/api/proxy/ai-service/v1/orgs/${this.orgId}/agent-categories/agents` + "?globalId=all",
    );
  }

  /** List all AI agent categories (Sales, Support, Development, etc.) */
  async listAiAgentCategories(orgId?: string): Promise<Array<{
    id: number;
    globalId: string;
    name: string;
    description: string;
    type: string;
    [key: string]: unknown;
  }>> {
    const org = orgId || this.orgId;
    return this.request<Array<{
      id: number;
      globalId: string;
      name: string;
      description: string;
      type: string;
      [key: string]: unknown;
    }>>(
      apiPath`/v4/api/proxy/ai-service/v1/orgs/${org}/agent-categories`,
    );
  }

  /** Get AI assistant state, prompt suggestions, and preferences for a workspace */
  async getAiAssistantState(workspaceId: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(
      apiPath`/ai-assistant/rest/workspaces/${workspaceId}/main-page`,
    );
  }

  /** List conversation threads for a specific AI agent */
  async listAiAgentThreads(agentId: string, orgId?: string): Promise<unknown[]> {
    const org = orgId || this.orgId;
    return this.request<unknown[]>(
      apiPath`/ai-assistant/rest/orgs/${org}/agents/${agentId}/threads`,
    );
  }

  /** Get favorited AI agents in the organization */
  async getAiAgentFavorites(orgId?: string): Promise<unknown[]> {
    const org = orgId || this.orgId;
    return this.request<unknown[]>(
      apiPath`/v4/api/proxy/ai-service/v1/orgs/${org}/agentFavorites`,
    );
  }

  /** Get public agent profile by global ID */
  async getAgentPublicProfile(agentGlobalId: string, orgId?: string): Promise<Record<string, unknown>> {
    const org = orgId || this.orgId;
    const text = await this.request<string>(
      apiPath`/v4/api/proxy/ai-service/v1/orgs/${org}/agents/${agentGlobalId}/public`,
      { responseType: "text" },
    );
    try {
      return accepted(JSON.parse(text));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      // Live, this endpoint sends a JSON body cut off mid-string (Content-Length matches the
      // cut, so the truncation is server-side). Keep only the top-level fields that arrived
      // complete, and say so.
      const partial = completeTopLevelFields(text);
      if (!partial) throw new FusebaseApiError(`Agent profile response is not valid JSON (${text.length} bytes)`, 200, "", text.slice(0, 500));
      return { ...accepted(partial), _truncated: true, _note: `FuseBase returned a truncated response (${text.length} bytes); only complete top-level fields are included.` };
    }
  }

  /**
   * Run a prompt or task with an AI agent in FuseBase Work.
   * Creates a new conversation thread or posts a message to an existing thread.
   */
  async runAiAgentTask(
    agentId: string,
    prompt: string,
    options: { workspaceId: string; threadId?: string; orgId?: string },
  ): Promise<Record<string, unknown>> {
    if (!options?.workspaceId) throw new Error("workspaceId is required to run an AI agent task");
    const org = options.orgId || this.orgId;
    const qs = `?workspaceId=${encodeURIComponent(options.workspaceId)}`;
    let threadId = options.threadId;
    if (!threadId) {
      // Creating a thread does not execute the agent. The current web client creates
      // an empty input context, then sends the free-form prompt to agent-messages.
      const thread = await this.request<{ id: string }>(
        apiPath`/ai-assistant/rest/orgs/${org}/agents/${agentId}/threads` + qs,
        { method: "POST", body: JSON.stringify({ input: {} }) },
      );
      if (!thread || typeof thread.id !== "string" || !thread.id) {
        throw new Error("FuseBase created no usable agent thread ID; execution was not started");
      }
      threadId = thread.id;
    }
    try {
      const stream = await this.request<string>(
        apiPath`/ai-assistant/rest/orgs/${org}/agent-messages` + qs + `&threadId=${encodeURIComponent(threadId)}`,
        {
          method: "POST",
          body: JSON.stringify({ text: prompt, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, files: [] }),
          responseType: "text",
          timeoutMs: 240_000,
        },
      );
      return parseAgentStream(stream, threadId);
    } catch (error) {
      throw new Error(`Agent execution did not confirm completion (thread ${threadId}); inspect this thread before retrying. ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }

  /**
   * Ask a configured scraping agent to extract web content. Fetching capability depends on that agent.
   */
  async scrapeUrlViaFirecrawl(
    url: string,
    options: { workspaceId: string; agentId?: string; formats?: string[]; prompt?: string },
  ): Promise<Record<string, unknown>> {
    let targetAgentId = options.agentId;
    if (!targetAgentId) {
      const agents = await this.listAgents();
      const scraperAgent = agents.find(
        (a) =>
          /firecrawl|scraper|web\s*parser/i.test(a.title || "") ||
          /firecrawl|scraper|web\s*parser/i.test(typeof a.description === "string" ? a.description : ""),
      );
      // No hardcoded fallback agent: an ID from another org would never work here (COR-6).
      if (!scraperAgent?.globalId) {
        throw new Error("No web-scraping agent (Firecrawl / scraper / web parser) found in this org; pass agentId explicitly.");
      }
      targetAgentId = scraperAgent.globalId;
    }

    const extractionPrompt = options.prompt
      ? `${options.prompt}\nTarget URL: ${url}`
      : `Please scrape and extract the content from the following URL into clean markdown: ${url}\nRequested formats: ${(options.formats || ["markdown"]).join(", ")}`;

    return this.runAiAgentTask(targetAgentId, extractionPrompt, { workspaceId: options.workspaceId });
  }

  /**
   * Legacy n8n-named wrapper for FuseBase Work's ActivePieces automation bridge.
   */
  async triggerN8nFlow(
    flowId: string,
    payload: Record<string, unknown> = {},
  ): Promise<unknown> {
    return this.triggerAutomationFlow(flowId, payload);
  }

  // ─── Mentions ─────────────────────────────────────────────────

  /** Get mentionable entities for a workspace */
  async getMentionEntities(
    workspaceId: string,
  ): Promise<FusebaseMentionEntity[] | FusebaseMentionDirectory> {
    return this.request<FusebaseMentionEntity[] | FusebaseMentionDirectory>(
      apiPath`/v2/api/web-editor/mention-entities/${workspaceId}`,
    );
  }

  // ─── Discovered Endpoints ─────────────────────────────────────

  /** Get the full sidebar/navigation menu tree */
  async getNavigationMenu(workspaceId?: string): Promise<FusebaseNavMenuItem[]> {
    let ws = workspaceId;
    if (!ws) {
      const workspaces = await this.listWorkspaces();
      ws = workspaces[0]?.workspaceId;
      if (!ws) throw new Error("getNavigationMenu: no workspaceId given and the organization has no workspaces to default to.");
    }
    return this.request<FusebaseNavMenuItem[]>(
      `/gwapi2/ft%3Anotes/menu?workspace=${encodeURIComponent(ws)}`,
    );
  }

  /** Get the activity stream for a workspace (comments, mentions, etc.) */
  async getActivityStream(workspaceId: string): Promise<FusebaseActivityItem> {
    return this.request<FusebaseActivityItem>(
      apiPath`/gwapi2/svc%3Anotification/workspaces/${workspaceId}/activityStream`,
    );
  }

  /** Get task usage (deadlines, reminders) for a workspace */
  async getTaskUsage(workspaceId: string): Promise<FusebaseTaskUsage> {
    return this.request<FusebaseTaskUsage>(
      apiPath`/gwapi2/ft%3Atasks/workspaces/${workspaceId}/usage`,
    );
  }

  /** Get recently updated notes across the org */
  async getRecentlyUpdatedNotes(): Promise<unknown> {
    return this.request<unknown>(
      apiPath`/v2/api/note-service-proxy/v1/orgs/${this.orgId}/recentlyUpdatedNotes`,
    );
  }

  /** Get task count for a workspace */
  async getTaskCount(workspaceId: string): Promise<{ count: number }> {
    return this.request<{ count: number }>(
      apiPath`/v2/api/task-service-proxy/v1/workspaces/${workspaceId}/tasks/count`,
    );
  }

  /** Get full workspace detail */
  async getWorkspaceDetail(workspaceId: string): Promise<FusebaseWorkspaceDetail> {
    return this.request<FusebaseWorkspaceDetail>(
      apiPath`/v2/api/workspace-service-proxy/v1/workspaces/${workspaceId}`,
    );
  }

  /** Get workspace email addresses */
  async getWorkspaceEmails(workspaceId: string): Promise<FusebaseWorkspaceEmail[] | FusebaseWorkspaceEmail> {
    return this.request<FusebaseWorkspaceEmail[] | FusebaseWorkspaceEmail>(
      apiPath`/v1/workspaces/${workspaceId}/emails`,
    );
  }

  /** Get file count across workspace or org */
  async getFileCount(params?: { workspaceId?: string; orgId?: string }): Promise<{ count: number }> {
    const qs = params?.workspaceId
      ? `?workspaceId=${encodeURIComponent(params.workspaceId)}`
      : `?orgId=${encodeURIComponent(params?.orgId || this.orgId)}`;
    return this.request<{ count: number }>(
      `/v2/api/bucket-service-proxy/v1/files/count${qs}`,
    );
  }

  /** Get AI feature usage for the org */
  async getAiUsage(): Promise<{ max: number; current: number }> {
    return this.request<{ max: number; current: number }>(
      apiPath`/gwapi2/ft%3Aai/orgs/${this.orgId}/usage`,
    );
  }

  /** Get org permissions with members, avatars, usage */
  async getOrgPermissions(): Promise<FusebaseOrgPermissions> {
    return this.request<FusebaseOrgPermissions>(
      apiPath`/gwapi2/ft%3Apermissions/orgs/${this.orgId}/members`,
    );
  }

  /** Get workspace info (quota reset dates, billing) */
  async getWorkspaceInfo(workspaceId: string): Promise<FusebaseWorkspaceInfo> {
    return this.request<FusebaseWorkspaceInfo>(
      apiPath`/api/workspaces/${workspaceId}/info`,
    );
  }

  /** Get tags for a specific note/page */
  async getNoteTags(workspaceId: string, noteId: string): Promise<string[]> {
    return this.request<string[]>(
      apiPath`/v2/api/workspaces/${workspaceId}/notes/${noteId}/tags`,
    );
  }

  // ─── High-Value Gap Endpoints ──────────────────────────────────

  markdownNote(workspaceId: string, operation: MarkdownOperation) {
    return gateMarkdownNote(this.gateBridge?.hasGate ? this.gateBridge : undefined, this.orgId, workspaceId, operation);
  }

  async getPageContent(workspaceId: string, noteId: string): Promise<string> {
    return (await this.readPageDocument(workspaceId, noteId)).text;
  }

  /** Preserve the source format. Markdown containing HTML examples must not be run through an HTML parser. */
  async readPageDocument(workspaceId: string, noteId: string): Promise<{ text: string; format: "html" | "markdown" }> {
    let wsError: string | undefined;
    let stale = false;
    if (this.cookie) {
      try {
        const { readContentViaWebSocket } = await import("./yjs-ws-writer.js");
        const result = await readContentViaWebSocket(this.host, workspaceId, noteId, this.cookie);
        // An empty page is a valid result, not a failure.
        if (result.success) return { text: result.html ?? "", format: "html" };
        wsError = result.error;
        stale = result.stale === true;
      } catch (err) {
        wsError = publicErrorMessage(err);
      }
      checkCancelled();
      // Gate Markdown has no comparable Yjs revision. A fallback here could
      // incorrectly validate a stale chunk or emit a spurious change event.
      if (stale || !this.gateBridge?.hasGate) throw new Error(`Page content read failed: ${wsError}`);
      console.warn(`[client] WebSocket getPageContent failed (${wsError}), falling back to Gate bridge...`);
    }
    if (this.gateBridge?.hasGate) {
      try {
        const res = await this.gateBridge.toolCall("getWorkspaceNote", { workspaceId, noteId });
        verifyNoteWorkspace(res, workspaceId);
        const source = gateItem(res, "note") ?? gatePayload(res);
        if (source.globalId === noteId && typeof source.md === "string") {
          return { text: source.md, format: "markdown" };
        }
        throw new Error("Gate getWorkspaceNote did not return Markdown. Verify the page id, content version and Notes read permission.");
      } catch (err) {
        console.error(`[client] Gate fallback getPageContent failed: ${publicErrorMessage(err)}`);
        throw err;
      }
    }
    throw new Error("Page content read failed: neither WebSocket nor Gate bridge available.");
  }

  /** Append markdown or blocks to an existing page without overwriting previous content */
  async appendPageContent(
    workspaceId: string,
    noteId: string,
    content: { markdown?: string; blocks?: ContentBlock[]; preparedGate?: GateContent },
  ): Promise<{ success: boolean; error?: string }> {
    if (content.preparedGate && this.cookie) throw new Error("Prepared Gate content requires a token-only profile.");
    if (content.blocks && content.markdown !== undefined) throw new Error("Provide only one of markdown or blocks.");
    if (this.cookie && (content.markdown || content.blocks)) {
      const { appendContentViaWebSocket } = await import("./yjs-ws-writer.js");
      let blocks = content.blocks;
      if (content.markdown) {
        const { markdownToSchema } = await import("./markdown-parser.js");
        blocks = markdownToSchema(content.markdown);
      }
      if (!blocks?.length) return { success: false, error: "Nothing to append. No content blocks were provided." };
      const result = await appendContentViaWebSocket(this.host, workspaceId, noteId, this.cookie, blocks);
      if (result.success) return result;
      // A failed WebSocket append may still have been applied (e.g. a timeout after the
      // update was sent). Only retry through Gate when the update provably never went out.
      if (!this.gateBridge?.hasGate || !content.markdown || !wsWriteNeverSent(result.error)) return result;
      console.warn(`[client] WebSocket appendPageContent failed (${publicErrorMessage(result.error)}), falling back to Gate bridge...`);
    }

    if (this.gateBridge?.hasGate && content.markdown) {
      try {
        const body = content.preparedGate ?? (await import("./gate-content.js")).prepareGateContent(content.markdown);
        const response = await this.gateBridge.toolCall("appendWorkspaceNoteContent", { workspaceId, noteId, body });
        verifyNoteWorkspace(response, workspaceId);
        const saved = gateItem(response, "note");
        if (saved?.globalId !== noteId || typeof saved.md !== "string") {
          throw new Error("Gate did not return the requested page and its refreshed Markdown. Check the page before retrying the append.");
        }
        return { success: true };
      } catch (err) {
        console.error(`[client] Gate fallback appendPageContent failed: ${publicErrorMessage(err)}`);
        return { success: false, error: publicErrorMessage(err) };
      }
    }

    return { success: false, error: "Neither active cookie session nor Gate bridge available for content append." };
  }

  /** Preserve the existing web editor route for sessions. Token-only clients use exact Dashboards contracts. */
  private get dashboardReads() {
    return !this.cookie && this.gateBridge?.hasDashboards ? new DashboardReads(this.gateBridge) : undefined;
  }

  private get dashboardWrites() {
    return !this.cookie && this.gateBridge?.hasDashboards ? new DashboardWrites(this.gateBridge) : undefined;
  }

  private checkDatabaseOrg(orgId = this.orgId) {
    if (!orgId || orgId !== this.orgId) throw new Error("Use the organization ID of the active profile, or select a matching profile.");
    return orgId;
  }

  private dashboardCatalog(orgId?: string) {
    const org = this.checkDatabaseOrg(orgId);
    const bridge = this.gateBridge;
    if (!this.cookie && bridge?.hasDashboards) {
      return new DashboardCatalog((operation, args) => bridge.toolCall(operation, args, "dashboards", { applyDefaults: false }), org);
    }
    return new DashboardCatalog(async (operation, args) => {
      const endpoint = operation === "getDashboards" ? "dashboards" : "databases";
      const query = new URLSearchParams(Object.entries(args).map(([name, value]) => [name, String(value)]));
      const path = `/v4/api/proxy/dashboard-service/v1/${endpoint}?${query}`;
      try {
        return await this.request(path);
      } catch (error) {
        // Catalog pages are GETs. Retry one timeout, never a cancellation or a write.
        if (!(error instanceof Error && error.name === "TimeoutError")) throw error;
        checkCancelled();
        reportProgress("Retrying a slow FuseBase catalog page");
        return this.request(path, { timeoutMs: 2 * TIMEOUT_GET });
      }
    }, org);
  }

  async listDashboards(page: number, limit: number, databaseId?: string) {
    return this.dashboardCatalog().summary(page, limit, databaseId);
  }

  async listDatabaseRowIds(dashboardId: string, offset: number, limit: number) {
    const query = { start_from: offset, limit };
    const value = !this.cookie && this.gateBridge?.hasDashboards
      ? await this.gateBridge.toolCall("listDashboardRows", { dashboardId, ...query }, "dashboards", { applyDefaults: false })
      : await this.request<unknown>(
        apiPath`/v4/api/proxy/dashboard-service/v1/dashboards/${dashboardId}/rows` + `?start_from=${offset}&limit=${limit}`,
      );
    return rowIds(value, dashboardId, offset, limit);
  }

  /** Get database/table view data */
  async getDatabaseData(
    dashboardId: string,
    viewId: string,
    options?: DataOptions,
  ) {
    const reads = this.dashboardReads;
    if (reads) return reads.data(dashboardId, viewId, options);
    const qs = dataParams(options);
    const data = await this.request<unknown>(
      apiPath`/v4/api/proxy/dashboard-service/v1/dashboards/${dashboardId}/views/${viewId}/data` + (qs ? `?${qs}` : ""),
    );
    return checkedViewData(data, options);
  }

  /**
   * Batch create, update, or patch dashboard rows and cell values.
   *
   * Endpoint: PUT /v4/api/proxy/dashboard-service/v1/dashboards/{dashboardId}/views/{viewId}/data/batch
   * Canonical read/write API for FuseBase Dashboards & Tables.
   */
  async batchPutDashboardData(
    dashboardId: string,
    viewId: string,
    rows: Array<BatchPutDashboardRow>,
  ): Promise<BatchResponse> {
    validateRows(rows);
    const writes = this.dashboardWrites;
    const result = writes ? await writes.batch(dashboardId, viewId, rows) : checkedBatchResponse(await this.request<unknown>(
      apiPath`/v4/api/proxy/dashboard-service/v1/dashboards/${dashboardId}/views/${viewId}/data/batch`,
      { method: "PUT", body: JSON.stringify({ rows }) },
    ));
    const ids = new Set(rows.map(row => row.root_index_value));
    const cells = result.data ?? result.rows ?? [];
    if (cells.some(cell => (cell.dashboard_id && cell.dashboard_id !== dashboardId) ||
        (cell.root_index_value && !ids.has(undefined) && !ids.has(cell.root_index_value)))) {
      throw new Error("Inconsistent dashboard or row IDs in batch response. Inspect the affected rows before retrying.");
    }
    return result;
  }

  /**
   * Resolve a system managed database alias (e.g. "companies_db", "deals_db", "meetings", "clients", "spaces").
   * Supports Flow canonical aliases including "deals_table", "deals_pipeline", "deals_all", and "trackers".
   */
  async resolveDatabaseAlias(alias: string): Promise<DatabaseAliasResolution> {
    if (!normalizedName(alias)) throw new Error("Supply a non-empty database name or alias.");
    let dbs: Database[];
    try {
      const all = await this.listAllDatabases();
      if (all?.success === false || !Array.isArray(all?.data)) throw new Error("Invalid or rejected database catalog.");
      dbs = all.data;
    } catch (error) {
      // Compact dashboard discovery may work even when expanded database access was denied.
      return { alias, found: false, lookupError: publicErrorMessage(error) };
    }
    return resolveTable(alias, dbs);
  }

  /** Expanded discovery includes standalone dashboards, entity names, parent IDs and default views. */
  async listDatabases(orgId?: string): Promise<ListedTable[]> {
    const catalog = await this.dashboardCatalog(orgId).dashboards();
    return catalog.data.map(item => ({
      dashboardId: item.global_id, databaseId: item.database_id ?? undefined,
      viewId: defaultView(item.views)?.global_id ?? "",
      entity: item.root_entity || item.name, title: item.name,
    }));
  }

  /** Resolve a database entity without guessing identifiers from the web UI. */
  async getDatabaseEntity(
    entity: string,
    options?: DataOptions,
    orgId?: string,
  ): Promise<FusebaseDatabaseViewData> {
    this.checkDatabaseOrg(orgId);
    const resolved = await this.resolveDatabaseAlias(entity);
    if (resolved?.dashboardId && resolved?.viewId) {
      return this.getDatabaseData(resolved.dashboardId, resolved.viewId, options);
    }

    const databases = await this.listDatabases(orgId);
    const db = uniqueTable(entity, databases);

    if (!db) {
      throw new Error(
        `Entity '${entity}' not found. Available entities: ${databases.map(d => d.entity).join(", ") || "none found"}. ` +
        `Tip: Use list_databases first to see available dashboard/view IDs, then call get_database_data directly.`
      );
    }

    if (!db.viewId) throw new Error(`Dashboard ${db.dashboardId} returned no view. Check get_dashboard_detail and supply viewId to get_database_data.`);
    return this.getDatabaseData(db.dashboardId, db.viewId, options);
  }

  /**
   * Create a new database (table/kanban) in the organization.
   *
   * Discovered via Playwright capture: POST /v4/api/proxy/dashboard-service/v1/databases
   * Returns 201 with the new database, dashboard, and view UUIDs.
   *
   * @param title - Database title
   * @param options - Optional metadata (description, icon, color)
   * @returns The created database object with dashboard/view UUIDs
   */
  async createDatabase(
    title: string,
    options?: {
      description?: string;
      icon?: string;
      color?: string;
      isPublic?: boolean;
    },
  ): Promise<{
    success: boolean;
    message: string;
    data: {
      global_id: string;
      title: string;
      is_public: boolean;
      metadata: Record<string, unknown>;
      dashboards: Array<{
        global_id: string;
        database_id: string;
        views?: Array<{
          global_id: string;
          [key: string]: unknown;
        }>;
        [key: string]: unknown;
      }>;
      [key: string]: unknown;
    };
  }> {
    return this.request(
      `/v4/api/proxy/dashboard-service/v1/databases`,
      {
        method: "POST",
        body: JSON.stringify({
          global_id: crypto.randomUUID(),
          title,
          is_public: options?.isPublic ?? false,
          metadata: {
            description: options?.description ?? title,
            icon: options?.icon ?? "default",
            favorite: false,
            color: options?.color ?? "fuchsia",
          },
          scopes: [{ scope_type: "org", scope_id: this.orgId }],
        }),
      },
    );
  }

  /**
   * Add a new row to a database entity table.
   *
   * Uses canonical batchPutDashboardData with create_new_row: true.
   * Automatically resolves column names to opaque item_key IDs.
   *
   * @param entity - Entity type or table name
   * @param options - Optional databaseId/dashboardId/viewId and initial row values
   */
  async addDatabaseRow(
    entity: string,
    options?: {
      databaseId?: string;
      dashboardId?: string;
      viewId?: string;
      orgId?: string;
      rowUuid?: string;
      values?: Record<string, unknown>;
    },
  ): Promise<{
    success: boolean;
    rowUuid: string;
    data?: unknown;
    dashboardId: string;
    viewId: string;
    entity: string;
  }> {
    // COR-2: never mix a caller-supplied id with ids resolved for a different table,
    // never write to guessed column keys, and never report success the API didn't give.
    this.checkDatabaseOrg(options?.orgId);
    const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
    let dashboardId = options?.dashboardId;
    let viewId = options?.viewId;
    // View ids known to belong to a resolved dashboard (used to validate a caller-supplied viewId).
    let knownViewIds: string[] | undefined;

    if (dashboardId) {
      if (!viewId) {
        let detail: DashboardResult<Dashboard>;
        try {
          detail = await this.getDashboardDetail(dashboardId);
        } catch (err) {
          throw new Error(
            `Could not load dashboard '${dashboardId}' to find its default view: ${errMsg(err)}. Pass viewId explicitly.`,
            { cause: err },
          );
        }
        const views = detail.data?.views;
        viewId = defaultView(views)?.global_id;
        if (!viewId) {
          throw new Error(`Dashboard '${dashboardId}' returned no views. Pass viewId explicitly.`);
        }
      }
    } else if (options?.databaseId) {
      const all = await this.listAllDatabases();
      const db = (all?.data ?? []).find((d) => d.global_id === options.databaseId);
      if (!db) {
        throw new Error(`Database '${options.databaseId}' not found. Use list_all_databases to find valid ids.`);
      }
      const dashboards = db.dashboards ?? [];
      const picks = dashboards.length === 1
        ? dashboards
        : dashboards.filter((d) => normalizedName(d.name) === normalizedName(entity) || normalizedName(d.root_entity) === normalizedName(entity));
      if (picks.length !== 1) {
        const list = dashboards.map((d) => `"${d.name}" (dashboardId ${d.global_id})`).join("; ") || "none";
        throw new Error(
          `Could not pick a single table for entity '${entity}' in database '${options.databaseId}'. ` +
          `Tables: ${list}. Pass dashboardId explicitly.`,
        );
      }
      dashboardId = picks[0].global_id;
      knownViewIds = (picks[0].views ?? []).map((v) => v.global_id);
      viewId = viewId || defaultView(picks[0].views)?.global_id;
    } else {
      const resolved = await this.resolveDatabaseAlias(entity);
      if (resolved.found && resolved.dashboardId) {
        dashboardId = resolved.dashboardId;
        knownViewIds = (resolved.views ?? []).map((v) => v.id);
        viewId = viewId || resolved.viewId;
      } else {
        const databases = await this.listDatabases(options?.orgId);
        const table = uniqueTable(entity, databases);
        if (table) {
          dashboardId = table.dashboardId;
          if (!viewId) viewId = table.viewId;
          else if (viewId !== table.viewId) knownViewIds = [table.viewId];
        }
      }
    }

    if (!dashboardId || !viewId) {
      throw new Error(
        `Could not resolve dashboardId and viewId for entity '${entity}'. Please provide dashboardId and viewId explicitly.`,
      );
    }
    if (options?.viewId && knownViewIds && knownViewIds.length > 0 && !knownViewIds.includes(options.viewId)) {
      throw new Error(
        `viewId '${options.viewId}' does not belong to the resolved table (dashboardId ${dashboardId}; views: ${knownViewIds.join(", ")}). ` +
        `Pass the matching dashboardId explicitly.`,
      );
    }

    // Resolve column keys if values were provided; unknown columns are an error, not raw keys.
    const rowValues: Array<{ item_key: string; value: unknown }> = [];
    if (options?.values && Object.keys(options.values).length > 0) {
      const mapping = await this.getViewSchema(dashboardId, viewId);
      const unknown: string[] = [];
      const assigned = new Set<string>();
      for (const [keyOrName, val] of Object.entries(options.values)) {
        const col = resolveColumn(mapping.columns, keyOrName);
        if (!col) { unknown.push(keyOrName); continue; }
        if (assigned.has(col.key)) throw new Error(`Column ${col.key} was assigned more than once. Use either the key or the display name.`);
        assigned.add(col.key);
        rowValues.push({ item_key: col.key, value: cellValue(col, val) });
      }
      if (unknown.length > 0) {
        const valid = mapping.columns.map((c) => `${c.name} (${c.key})`).join(", ") || "none";
        throw new Error(
          `Unknown column(s) for dashboard ${dashboardId} / view ${viewId}: ${unknown.join(", ")}. Valid columns: ${valid}.`,
        );
      }
    }

    // The SDK accepts a caller-chosen UUID, including for empty rows. Never infer it from a busy table.
    const rowUuid = options?.rowUuid ?? crypto.randomUUID();
    try {
      const result = await this.batchPutDashboardData(dashboardId, viewId, [
        { create_new_row: true, root_index_value: rowUuid, values: rowValues },
      ]);
      if (!result || result.success === false || result.error) {
        throw new Error(publicErrorMessage(result?.message ?? result?.error ?? "Missing batch confirmation."));
      }
      return { success: true, rowUuid, data: result, dashboardId, viewId, entity };
    } catch (error) {
      throw new Error(
        `Row creation unconfirmed. Check rowIds ["${rowUuid}"] in dashboard ${dashboardId}, view ${viewId} before retrying. ${publicErrorMessage(error)}`,
        { cause: error },
      );
    }
  }

  /**
   * Delete a row from a database dashboard.
   *
   * Endpoint: DELETE /v4/api/proxy/dashboard-service/v1/dashboards/{dashboardId}/rows/{rowId}
   * Confirmed via browser intercept — standard REST DELETE, not server actions.
   */
  async deleteRow(
    dashboardId: string,
    rowId: string,
  ): Promise<{ success: boolean; message: string }> {
    const writes = this.dashboardWrites;
    if (writes) return writes.deleteRow(dashboardId, rowId);
    return this.deleteDashboardItem(apiPath`/v4/api/proxy/dashboard-service/v1/dashboards/${dashboardId}/rows/${rowId}`, "Row");
  }

  /**
   * Move a kanban card to a different column by updating the grouped column's cell value.
   * This is a convenience wrapper around updateDatabaseCell.
   *
   * @param dashboardId - Dashboard (table) ID
   * @param viewId - View ID
   * @param rowUuid - Row UUID of the card to move
   * @param groupByColumnKey - The column key used for kanban grouping
   * @param newValue - The new value for that column (moves card to that group)
   */
  async moveKanbanCard(
    dashboardId: string,
    viewId: string,
    rowUuid: string,
    groupByColumnKey: string,
    newValue: unknown,
  ): Promise<{ success: boolean; message: string; data?: unknown }> {
    return this.updateDatabaseCell(dashboardId, viewId, rowUuid, groupByColumnKey, newValue);
  }

  /**
   * List available relation targets and existing lookups for a dashboard.
   *
   * Browser-intercepted endpoint:
   * GET /v4/api/proxy/dashboard-service/v1/dashboards/{dashboardId}/allowed-items?source_view_ids={viewId}&include_possible_lookup_items=true
   */
  async listRelations(
    dashboardId: string,
    viewId?: string,
  ): Promise<{ success: boolean; data: unknown }> {
    if (this.dashboardReads) {
      if (viewId) throw new Error("Token relation discovery is dashboard-wide. Omit viewId and use get_database_schema for the selected view.");
      return this.dashboardReads.relations(dashboardId);
    }
    const qs = viewId
      ? `?source_view_ids=${encodeURIComponent(viewId)}&include_possible_lookup_items=true`
      : `?include_possible_lookup_items=true`;
    const result = await this.request<unknown>(
      apiPath`/v4/api/proxy/dashboard-service/v1/dashboards/${dashboardId}/allowed-items` + qs,
    );
    return { success: true, data: result };
  }

  /**
   * Create a new table (dashboard) within a database.
   *
   * A table is a dashboard with its own schema and default view, not a view of an
   * existing table. The parent ID is the database UUID.
   */
  async createDashboardTable(
    databaseId: string,
    title: string,
  ): Promise<unknown> {
    return this.request(
      "/v4/api/proxy/dashboard-service/v1/dashboards",
      {
        method: "POST",
        body: JSON.stringify({
          global_id: crypto.randomUUID(),
          database_id: databaseId,
          name: title,
          root_entity: "custom",
          scopes: [{ scope_type: "org", scope_id: this.orgId }],
          schema: {
            root_entity: "custom",
            root_index_key: "rowUuid",
            items: [],
            sections: [],
            data_sections: { section_type: "view", section_key: "view" },
            metadata: {
              version: "1.0.0",
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
              migrations: [],
            },
            readonly: false,
          },
        }),
      },
    );
  }

  /**
   * Delete a relation by its ID.
   *
   * Endpoint: DELETE /v4/api/proxy/dashboard-service/v1/relations/{relationId}
   */
  async deleteRelation(
    relationId: string,
    dashboardId?: string,
  ): Promise<{ success: boolean; message: string }> {
    if (dashboardId !== undefined) {
      const info = await this.getRelationDetails(relationId, false);
      if (!info.success) throw new Error("Relation lookup failed. No delete was sent.");
      checkRelation(info.data, relationId, dashboardId);
    }
    const writes = this.dashboardWrites;
    if (writes) return writes.deleteRelation(relationId);
    return this.deleteDashboardItem(apiPath`/v4/api/proxy/dashboard-service/v1/relations/${relationId}`, "Relation");
  }

  /**
   * Add row mappings to a relation (linking a row in source table to a row in target table).
   *
   * Endpoint: POST /v4/api/proxy/dashboard-service/v1/relations/{relationId}/rows
   */
  async addRelationRows(
    relationId: string,
    rows: Array<{ source_index: string; target_index: string }>,
  ): Promise<{ success: boolean; data: unknown }> {
    const writes = this.dashboardWrites;
    if (writes) return writes.link(relationId, rows);
    const result = await this.request<unknown>(
      apiPath`/v4/api/proxy/dashboard-service/v1/relations/${relationId}/rows`,
      {
        method: "POST",
        body: JSON.stringify({ rows }),
      },
    );
    return { success: true, data: result };
  }

  /**
   * Remove row mappings from a relation.
   *
   * Endpoint: DELETE /v4/api/proxy/dashboard-service/v1/relations/{relationId}/rows
   *
   * COR-9: a DELETE with no source_index/target_index removes EVERY mapping on the
   * relation, so that form is only sent when `unlinkAll: true` is passed explicitly.
   */
  async deleteRelationRows(
    relationId: string,
    options?: { source_index?: string; target_index?: string; unlinkAll?: boolean; confirm?: boolean },
  ): Promise<{ success: boolean; message?: string; confirmationRequired?: boolean; preview?: unknown }> {
    if (options?.unlinkAll && (options.source_index || options.target_index)) throw new Error("Choose row IDs or unlinkAll.");
    if (!options?.source_index && !options?.target_index && options?.unlinkAll !== true) {
      throw new Error(
        "Refusing to unlink rows without source_index/target_index: that would remove every link on the relation. " +
        "Pass row IDs, or unlinkAll: true to intentionally remove all links.",
      );
    }
    const writes = this.dashboardWrites;
    if (writes) return writes.unlink(relationId, options);
    if (options.confirm === false) throw new Error("Web sessions do not support unlink previews. No links were removed.");
    const params = new URLSearchParams();
    if (options?.source_index) params.set("source_index", options.source_index);
    if (options?.target_index) params.set("target_index", options.target_index);
    const qs = params.toString() ? `?${params.toString()}` : "";

    await this.request(
      apiPath`/v4/api/proxy/dashboard-service/v1/relations/${relationId}/rows` + qs,
      { method: "DELETE" },
    );
    return { success: true, message: "Relation row(s) removed successfully" };
  }

  /**
   * Get relation metadata and optionally active row mappings.
   *
   * Endpoint: GET /v4/api/proxy/dashboard-service/v1/relations/{relationId}?include_rows={includeRows}
   */
  async getRelationDetails(
    relationId: string,
    includeRows: boolean = true,
  ): Promise<{ success: boolean; data: unknown }> {
    const reads = this.dashboardReads;
    if (reads) return reads.relation(relationId, includeRows);
    const result = await this.request<unknown>(
      apiPath`/v4/api/proxy/dashboard-service/v1/relations/${relationId}` + `?include_rows=${encodeURIComponent(includeRows)}`,
    );
    checkRelation(result, relationId);
    return { success: true, data: result };
  }

  /**
   * Update row ordering for a dashboard view/section.
   *
   * Endpoint: PUT /v4/api/proxy/dashboard-service/v1/dashboards/{dashboardId}/rows/order
   *   ?view_id=…&section_type=…&section_key=…&section_value=…
   * Body: { row_orders: [{ row_uuid, sort_order }] } — sort_order is 1-based.
   * Source: @fusebase/dashboard-service-sdk 1.33.4 (CustomDashboardRowsApi.updateDashboardRowOrder,
   * UpdateRowOrderRequestContract). Not yet confirmed against a live capture.
   */
  async updateDashboardRowOrder(
    dashboardId: string,
    viewId: string,
    rowOrders: Array<{ row_uuid: string; sort_order: number }>,
    options?: { section_type?: string; section_key?: string; section_value?: string },
  ): Promise<{ success: boolean; message?: string }> {
    const sectionType = options?.section_type ?? "view";
    const sectionKey = options?.section_key ?? "view";
    const sectionValue = options?.section_value ?? viewId;
    if (!rowOrders.length || rowOrders.some(r => !r.row_uuid.trim() || !Number.isSafeInteger(r.sort_order) || r.sort_order < 1)
        || new Set(rowOrders.map(r => r.row_uuid)).size !== rowOrders.length || new Set(rowOrders.map(r => r.sort_order)).size !== rowOrders.length) {
      throw new Error("Use unique row IDs and unique 1-based row positions.");
    }
    const writes = this.dashboardWrites;
    if (writes) {
      if (options?.section_value !== undefined) throw new Error("The current Dashboards MCP does not accept section_value.");
      return writes.order(dashboardId, viewId, rowOrders, sectionType, sectionKey);
    }
    await this.request(
      apiPath`/v4/api/proxy/dashboard-service/v1/dashboards/${dashboardId}/rows/order` +
        `?view_id=${encodeURIComponent(viewId)}&section_type=${encodeURIComponent(sectionType)}` +
        `&section_key=${encodeURIComponent(sectionKey)}&section_value=${encodeURIComponent(sectionValue)}`,
      {
        method: "PUT",
        body: JSON.stringify({ row_orders: rowOrders }),
      },
    );
    return { success: true, message: "Row orders updated successfully" };
  }

  // ────────────────────────────────────────────────────
  // Database & Dashboard CRUD (dashboard-service REST API)
  // Discovered via Playwright capture + API probing
  // ────────────────────────────────────────────────────

  /**
   * List all databases in the organization via the dashboard-service REST API.
   *
   * Endpoint: GET /v4/api/proxy/dashboard-service/v1/databases?scope_type=org&scope_id={orgId}
   * Returns 200 with array of database objects including dashboards and views.
   */
  async listAllDatabases(): Promise<DashboardResult<Database[]>> {
    return this.dashboardCatalog().databases();
  }

  /**
   * Get detailed information about a specific database.
   *
   * Endpoint: GET /v4/api/proxy/dashboard-service/v1/databases/{dbId}
   * Returns database metadata, scopes, and nested dashboards with their views.
   */
  async getDatabaseDetail(dbId: string): Promise<DashboardResult<Database>> {
    const reads = this.dashboardReads;
    if (reads) return reads.database(dbId);
    const result = await this.request<DashboardResult<Database>>(
      apiPath`/v4/api/proxy/dashboard-service/v1/databases/${dbId}`,
    );
    if (result.data?.global_id !== dbId) throw new Error("The database service returned a different database ID than requested.");
    return result;
  }

  /**
   * Update a database's title, metadata, or public status.
   *
   * Endpoint: PUT /v4/api/proxy/dashboard-service/v1/databases/{dbId}
   * Note: Uses PUT (PATCH returns 404).
   */
  async updateDatabase(
    dbId: string,
    updates: {
      title?: string;
      description?: string;
      icon?: string;
      color?: string;
      isPublic?: boolean;
      favorite?: boolean;
    },
  ): Promise<{
    success: boolean;
    message: string;
    data: Record<string, unknown>;
  }> {
    const body: Record<string, unknown> = {};
    if (updates.title !== undefined) body.title = updates.title;
    if (updates.isPublic !== undefined) body.is_public = updates.isPublic;

    // Metadata fields are nested
    const metadata: Record<string, unknown> = {};
    if (updates.description !== undefined) metadata.description = updates.description;
    if (updates.icon !== undefined) metadata.icon = updates.icon;
    if (updates.color !== undefined) metadata.color = updates.color;
    if (updates.favorite !== undefined) metadata.favorite = updates.favorite;
    if (Object.keys(metadata).length > 0) body.metadata = metadata;

    return this.request(
      apiPath`/v4/api/proxy/dashboard-service/v1/databases/${dbId}`,
      { method: "PUT", body: JSON.stringify(body) },
    );
  }

  /** Dashboard DELETE routes can return either a success envelope or HTTP 204. */
  private async deleteDashboardItem(path: string, label: string) {
    const reply = await this.request<unknown>(path, { method: "DELETE" });
    if (reply === undefined || reply === "") return { success: true, message: `${label} deleted successfully` };
    const receipt = z.looseObject({ success: z.literal(true), message: z.string().default(`${label} deleted successfully`) }).safeParse(reply);
    if (!receipt.success) throw new Error(`No confirmation for ${label} deletion. Read it back before retrying.`);
    return receipt.data;
  }

  /**
   * Delete a database and all its dashboards/tables/views.
   *
   * Endpoint: DELETE /v4/api/proxy/dashboard-service/v1/databases/{dbId}
   * Returns 204 No Content on success.
   */
  async deleteDatabase(dbId: string): Promise<{ success: boolean; message: string }> {
    return this.deleteDashboardItem(apiPath`/v4/api/proxy/dashboard-service/v1/databases/${dbId}`, "Database");
  }

  /**
   * Duplicate (copy) a database including tables, views, relations, and optionally data.
   *
   * Endpoint: POST /v4/api/proxy/dashboard-service/v1/databases/copy-from/database?copy_tables=true&copy_views=true&copy_relations=true&copy_data={copyData}&create_default_rows=true
   * Body: { source_database_id: string }
   * Returns 201 with the new database.
   */
  async duplicateDatabase(
    sourceDbId: string,
    options?: { copyData?: boolean },
  ): Promise<{
    success: boolean;
    message: string;
    data: Record<string, unknown>;
  }> {
    const copyData = options?.copyData !== false;
    const qs = `copy_tables=true&copy_views=true&copy_relations=true&copy_data=${copyData}&create_default_rows=true`;
    return this.request(
      `/v4/api/proxy/dashboard-service/v1/databases/copy-from/database?${qs}`,
      {
        method: "POST",
        body: JSON.stringify({
          global_id: crypto.randomUUID(),
          source_database_id: sourceDbId,
          scopes: [{ scope_type: "org", scope_id: this.orgId }],
        }),
      },
    );
  }

  /**
   * Get detailed information about a dashboard (table within a database).
   * Includes the views array, which lists all custom views for this dashboard.
   *
   * Endpoint: GET /v4/api/proxy/dashboard-service/v1/dashboards/{dashboardId}
   * Returns dashboard metadata, root_entity, and nested views.
   */
  async getDashboardDetail(dashboardId: string): Promise<DashboardResult<Dashboard>> {
    const reads = this.dashboardReads;
    if (reads) return reads.dashboard(dashboardId);
    const result = await this.request<DashboardResult<Dashboard>>(
      apiPath`/v4/api/proxy/dashboard-service/v1/dashboards/${dashboardId}`,
    );
    if (result.data?.global_id !== dashboardId) throw new Error("The dashboard service returned a different dashboard ID than requested.");
    return result;
  }

  /**
   * Delete a dashboard (table within a database).
   *
   * Endpoint: DELETE /v4/api/proxy/dashboard-service/v1/dashboards/{dashboardId}
   * Returns 200 with success message.
   */
  async deleteDashboard(dashboardId: string): Promise<{
    success: boolean;
    message: string;
  }> {
    return this.deleteDashboardItem(apiPath`/v4/api/proxy/dashboard-service/v1/dashboards/${dashboardId}`, "Dashboard");
  }

  /** Web view settings and saved filters have separate contracts. Validate both before sending either. */
  async updateView(dashboardId: string, viewId: string, updates: ViewUpdates) {
    const route = apiPath`/v4/api/proxy/dashboard-service/v1/dashboards/${dashboardId}/views/${viewId}`;
    const writes = this.dashboardWrites;
    if (writes && (updates.name !== undefined || updates.hidden_columns !== undefined)) {
      throw new Error("Renaming a view or hiding columns requires a web session. A Dashboards token can set filters and sorting.");
    }
    const key = JSON.stringify([this.host, this.orgId, dashboardId, viewId]);
    return withViewLock(key, async () => {
      const needsSchema = updates.hidden_columns || updates.filters || updates.sorts || updates.expectedSchemaHash;
      const view = needsSchema ? await this.getViewSchema(dashboardId, viewId) : undefined;
      if (updates.expectedSchemaHash && view?.schemaHash !== updates.expectedSchemaHash) {
        throw new Error("The view schema has changed. Read get_database_schema again before modifying the view.");
      }
      const resolve = (name: string) => {
        const col = view && resolveColumn(view.columns, name);
        if (!col) throw new Error(`Unknown column "${name}". Use get_database_schema to check the view.`);
        return col.key;
      };
      const { name, hidden, filterBody } = planViewUpdate(updates, view?.filters, resolve);
      const changeView = Boolean(name || hidden);
      const put = async (path: string, body: unknown) => {
        const result = await this.request<unknown>(path, { method: "PUT", body: JSON.stringify(body) });
        const receipt = z.looseObject({ success: z.literal(true), data: z.unknown().optional(), message: z.string().optional() }).safeParse(result);
        if (result !== undefined && !receipt.success) {
          throw new Error("The dashboard service did not confirm this change. Inspect the view before retrying.");
        }
        return receipt.data;
      };
      let result;
      if (changeView) {
        const body: { name?: string; schema?: ViewSchema } = {};
        if (name) body.name = name;
        if (hidden && view) {
          body.schema = view.rawSchema;
          for (const item of body.schema.items) item.hidden = hidden.has(item.key);
        }
        result = await put(route, body);
      }
      if (filterBody) {
        try {
          result = writes ? await writes.updateFilters(dashboardId, viewId, filterBody) : await put(route + "/filters", filterBody);
        } catch (error) {
          if (!changeView) throw error;
          throw new Error(`View settings saved, but filter or sort changes are unconfirmed for ${viewId}. Inspect before retrying. ${publicErrorMessage(error)}`, { cause: error });
        }
      }
      return {
        ...result, success: true, message: result?.message ?? "View updated.",
        viewId, dashboardId, viewUpdated: changeView, filtersUpdated: Boolean(filterBody),
      };
    });
  }

  /**
   * Switch a view's representation / display mode.
   *
   * - "table" and "kanban" use: POST .../representations/{type} → 201
   * - "board", "calendar", "timeline", "gallery", "list", "grid" use:
   *   PUT .../views/{viewId} with { default_representation_template_id: type } → 200
   */
  async setViewRepresentation(
    dashboardId: string,
    viewId: string,
    representationType:
      | "table"
      | "kanban"
      | "board"
      | "calendar"
      | "timeline"
      | "gallery"
      | "list"
      | "grid",
  ): Promise<{
    success: boolean;
    message: string;
  }> {
    const writes = this.dashboardWrites;
    if (writes) return writes.representation(dashboardId, viewId, representationType);
    if (representationType === "table" || representationType === "kanban") {
      return this.request(
        apiPath`/v4/api/proxy/dashboard-service/v1/dashboards/${dashboardId}/views/${viewId}/representations/${representationType}`,
        { method: "POST" },
      );
    }
    // board, calendar, timeline, gallery, list, grid use PUT on the view
    return this.request(
      apiPath`/v4/api/proxy/dashboard-service/v1/dashboards/${dashboardId}/views/${viewId}`,
      {
        method: "PUT",
        body: JSON.stringify({
          default_representation_template_id: representationType,
        }),
      },
    );
  }

  /** Get managed dashboard and view representation templates (e.g. Table, Kanban) */
  async getDashboardTemplates(orgId?: string, workspaceId?: string): Promise<unknown> {
    const org = orgId || this.orgId;
    let url = `/v4/api/dashboard/representation-templates?orgId=${encodeURIComponent(org)}`;
    if (workspaceId) url += `&workspaceId=${encodeURIComponent(workspaceId)}`;
    return this.request<unknown>(url);
  }

  /** Get master database and dashboard entity templates (All workspaces, All portals, All forms, Custom table, All clients) */
  async getDatabaseEntityTemplates(page = 1, limit = 20): Promise<{
    page?: number;
    limit?: number;
    nextPage?: number | null;
    success: boolean;
    message: string;
    data: Array<{
      global_id: string;
      name: string;
      root_entity: string;
      schema: Record<string, unknown>;
    }>;
  }> {
    if (this.dashboardReads) return this.dashboardReads.templates(page, limit);
    if (page !== 1 || limit !== 20) throw new Error("Template pagination requires a Dashboards token without a web session.");
    return this.request(
      `/v4/api/proxy/dashboard-service/v1/templates`,
    );
  }

  /**
   * Set the grouping column for a kanban/board view.
   *
   * Sends: POST /dashboards/{id}/views/{id}/representations/{type}
   * with body: { settings: { groupByField: columnKey, displayFields: [...] } }
   */
  async setViewGrouping(
    dashboardId: string,
    viewId: string,
    groupByColumnKey: string,
    representationType: "kanban" | "board" = "kanban",
    displayFields?: string[],
  ): Promise<{
    success: boolean;
    message: string;
    data: Record<string, unknown>;
  }> {
    // If displayFields not provided, fetch schema to get all column keys
    let fields = displayFields;
    if (!fields) {
      const schema = await this.getViewSchema(dashboardId, viewId);
      fields = schema.columns.map((col) => col.key);
      if (!fields.includes(groupByColumnKey)) {
        throw new Error("Grouping column is missing from this view. Check get_database_schema before retrying.");
      }
    }

    const writes = this.dashboardWrites;
    if (writes) return writes.representation(dashboardId, viewId, representationType, { groupByField: groupByColumnKey, displayFields: fields });
    return this.request(
      apiPath`/v4/api/proxy/dashboard-service/v1/dashboards/${dashboardId}/views/${viewId}/representations/${representationType}`,
      {
        method: "POST",
        body: JSON.stringify({
          settings: {
            groupByField: groupByColumnKey,
            displayFields: fields,
          },
        }),
      },
    );
  }

  /** Always start from a fresh, validated view and preserve unknown schema and column fields. */
  private async editSchema<T extends Record<string, unknown>>(
    dashboardId: string, viewId: string, expectedSchemaHash: string | undefined,
    edit: (schema: ViewSchema) => T | Promise<T>,
  ) {
    if (this.dashboardWrites) throw new Error("Editing view columns requires a FuseBase web session.");
    const key = JSON.stringify([this.host, this.orgId, dashboardId, viewId]);
    return withViewLock(key, async () => {
      const { rawSchema, schemaHash } = await this.getViewSchema(dashboardId, viewId);
      if (expectedSchemaHash && schemaHash !== expectedSchemaHash) {
        throw new Error("The view schema has changed. Read get_database_schema again before modifying columns.");
      }
      const result = await edit(rawSchema);
      if (new Set(rawSchema.items.map(item => item.key)).size !== rawSchema.items.length) {
        throw new Error("Duplicate column key. No schema change was sent.");
      }
      try {
        const response = await this.request<unknown>(
          apiPath`/v4/api/proxy/dashboard-service/v1/dashboards/${dashboardId}/views/${viewId}`,
          { method: "PUT", body: JSON.stringify({ schema: rawSchema }) },
        );
        const parsed = z.looseObject({ success: z.boolean().optional(), data: z.record(z.string(), z.unknown()).nullish() }).safeParse(response);
        if (response !== undefined && (!parsed.success || parsed.data.success === false ||
            (parsed.data.success !== true && !parsed.data.data))) {
          throw new Error("The dashboard service did not confirm the schema update. Re-read the view before retrying.");
        }
        return { success: true, ...result, data: parsed.data?.data ?? {} };
      } catch (error) {
        if (typeof result.relationId === "string") {
          throw new Error(`Relation ${result.relationId} was created but its column was not confirmed. Inspect this relation before retrying. ${publicErrorMessage(error)}`, { cause: error });
        }
        throw error;
      }
    });
  }

  async setColumnWidth(dashboardId: string, viewId: string, columnKey: string, width: number, expectedSchemaHash?: string) {
    if (!Number.isInteger(width) || width <= 0) throw new Error("Column width must be a positive integer.");
    return this.editSchema(dashboardId, viewId, expectedSchemaHash, ({ items }) => {
      const column = items.find(item => item.key === columnKey);
      if (!column) throw new Error(`Column key "${columnKey}" is missing from the view.`);
      column.metadata = { ...column.metadata, width };
      return { message: `Column "${columnKey}" resized to ${width} pixels.` };
    });
  }

  /**
   * Create a new view within a dashboard.
   *
   * Endpoint: POST /v4/api/proxy/dashboard-service/v1/dashboards/{dashboardId}/views
   * Returns 201 with the new view.
   */
  async createView(
    dashboardId: string,
    name?: string,
  ): Promise<{
    success: boolean;
    message: string;
    data: { global_id: string; dashboard_id: string; name: string; [key: string]: unknown };
  }> {
    const writes = this.dashboardWrites;
    if (writes) return writes.createView(dashboardId, name || "New View");
    // The web API requires global_id, name, AND the full column schema.
    // Fetch schema from the existing default view of this dashboard.
    const detail = await this.getDashboardDetail(dashboardId);
    const defaultViewId = defaultView(detail.data.views)?.global_id;
    if (!defaultViewId) throw new Error("No source view is available. Verify the dashboard before creating a view.");
    const { rawSchema: schema } = await this.getViewSchema(dashboardId, defaultViewId);
    const body = {
      global_id: crypto.randomUUID(),
      name: name || "New View",
      schema,
      filters: { logic: "AND", conditions: [] },
    };
    return this.request(
      apiPath`/v4/api/proxy/dashboard-service/v1/dashboards/${dashboardId}/views`,
      { method: "POST", body: JSON.stringify(body) },
    );
  }

  /**
   * Delete a view from a dashboard. Cannot delete the default view.
   *
   * Endpoint: DELETE /v4/api/proxy/dashboard-service/v1/dashboards/{dashboardId}/views/{viewId}
   */
  async deleteView(
    dashboardId: string,
    viewId: string,
  ): Promise<{ success: boolean; message: string }> {
    return this.deleteDashboardItem(apiPath`/v4/api/proxy/dashboard-service/v1/dashboards/${dashboardId}/views/${viewId}`, "View");
  }

  /**
   * Duplicate an existing view within a dashboard.
   *
   * Creates a new view by copying the source view's schema, filters, and configuration.
   * Uses the createView endpoint with source_view_id to clone the view.
   *
   * @param dashboardId - Dashboard containing the view
   * @param sourceViewId - View to duplicate
   * @param name - Optional name for the new view (defaults to "Copy of {sourceViewId}")
   */
  async duplicateView(
    dashboardId: string,
    sourceViewId: string,
    name?: string,
  ): Promise<{ success: boolean; data: unknown }> {
    // First, get the source view's schema and filters
    const { rawSchema: schema, filters: current } = await this.getViewSchema(dashboardId, sourceViewId);
    const filters = current ?? { logic: "AND", conditions: [] };

    return this.request(
      apiPath`/v4/api/proxy/dashboard-service/v1/dashboards/${dashboardId}/views`,
      {
        method: "POST",
        body: JSON.stringify({
          global_id: crypto.randomUUID(),
          name: name || `Copy of View`,
          schema,
          filters,
          source_view_id: sourceViewId,
        }),
      },
    );
  }

  /**
   * Import CSV data into a new database dashboard.
   *
   * Endpoint: POST /v4/api/proxy/dashboard-service/v1/dashboards/import/csv
   * Accepts multipart form data with the CSV file.
   *
   * @param csvContent - CSV content as a string
   * @param databaseId - Database ID
   * @param dashboardId - Dashboard (table) ID to import into
   * @param viewId - View ID to import into
   * @param options.delimiter - CSV delimiter (default: ",")
   * @param options.mapping - Column mapping array (auto-generated from CSV headers if omitted)
   */
  async importCSV(
    csvContent: string,
    databaseId: string,
    dashboardId: string,
    viewId: string,
    options?: {
      delimiter?: CsvDelimiter;
      mapping?: CsvMapping[];
    },
  ): Promise<{ success: boolean; data: unknown }> {
    const delimiter = options?.delimiter || ",";

    const mapping = csvMapping(csvContent, delimiter, options?.mapping);
    if (!databaseId.trim()) {
      const { data } = await this.getDashboardDetail(dashboardId);
      if (!data?.database_id || data.global_id !== dashboardId) {
        throw new Error("CSV import requires a databaseId. Provide the parent database ID for this dashboard.");
      }
      databaseId = data.database_id;
    }

    // POST everything as multipart form data, matching the official dashboard-service SDK
    // (importDashboardFromCsv): the file in `file`, the ids and delimiter as plain fields,
    // and `mapping` as a JSON string. Bracket-style query parameters are not parsed by the
    // server ("mapping.columns must be provided"), and a GET can't carry the file (COR-3).
    const blob = new Blob([csvContent], { type: "text/csv" });
    const formData = new FormData();
    formData.append("file", blob, "import.csv");
    formData.append("database_id", databaseId);
    formData.append("dashboard_id", dashboardId);
    formData.append("view_id", viewId);
    formData.append("delimiter", delimiter);
    formData.append("mapping", JSON.stringify({ columns: mapping }));

    const data = await this.request<unknown>(
      `/v4/api/proxy/dashboard-service/v1/dashboards/import/csv`,
      { method: "POST", body: formData },
    );
    return { success: true, data };
  }

  /**
   * Rename a column in a database view.
   *
   * Updates the column's name in the view schema via PUT.
   *
   * @param dashboardId - Dashboard containing the view
   * @param viewId - View containing the column
   * @param columnKey - The 8-char column key to rename
   * @param newName - New name for the column
   */
  async renameColumn(dashboardId: string, viewId: string, columnKey: string, newName: string, expectedSchemaHash?: string) {
    if (!newName.trim()) throw new Error("Column name must not be blank.");
    return this.editSchema(dashboardId, viewId, expectedSchemaHash, ({ items }) => {
      const column = items.find(item => item.key === columnKey);
      if (!column) throw new Error(`Column key "${columnKey}" is missing from the view.`);
      column.name = newName;
      return { message: `Column "${columnKey}" renamed to "${newName}".` };
    });
  }

  /** Move the specified keys first. Identifiers must be unique and all other columns retain their order. */
  async reorderColumns(dashboardId: string, viewId: string, orderedKeys: string[], expectedSchemaHash?: string) {
    if (!orderedKeys.length || new Set(orderedKeys).size !== orderedKeys.length) {
      throw new Error("Provide at least one column key without duplicates.");
    }
    return this.editSchema(dashboardId, viewId, expectedSchemaHash, schema => {
      const remaining = new Map(schema.items.map(item => [item.key, item]));
      const ordered = orderedKeys.map(key => {
        const item = remaining.get(key);
        if (!item) throw new Error(`Column key "${key}" is missing from the view.`);
        remaining.delete(key);
        return item;
      });
      schema.items = [...ordered, ...remaining.values()];
      return { message: `Columns reordered: ${orderedKeys.join(", ")}` };
    });
  }

  /**
   * Export a dashboard view as CSV.
   *
   * Endpoint: GET /v4/api/proxy/dashboard-service/v1/dashboards/{dashboardId}/export/csv?view_id={viewId}&delimiter={delimiter}
   * Supported delimiters: comma (,), semicolon (;), pipe (|), tab (\t), caret (^)
   * Returns raw CSV text.
   */
  async exportCSV(
    dashboardId: string,
    viewId: string,
    delimiter: "," | ";" | "|" | "\t" | "^" = ",",
  ): Promise<{ success: boolean; csv: string }> {
    const url = apiPath`/v4/api/proxy/dashboard-service/v1/dashboards/${dashboardId}/export/csv` +
      `?view_id=${encodeURIComponent(viewId)}&delimiter=${encodeURIComponent(delimiter)}`;
    const response = await this.send(url, { timeoutMs: TIMEOUT_DOWNLOAD });
    const type = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    if (type === "application/json" || type?.endsWith("+json") || type === "text/html") {
      await webResponse(response, false);
      throw new Error("FuseBase did not return a CSV export. Check the dashboard and view IDs.");
    }
    const csv = await readBoundedText(response);
    if (/^\s*<(?:!doctype|html|head|body|script|meta|title)\b/i.test(csv)) throw new Error("FuseBase returned HTML instead of CSV. Check your session.");
    return { success: true, csv };
  }

  /**
   * Get the column schema for a database view.
   *
   * Schema is returned by the view detail endpoint, nested under data.schema.items[].
   * Each item contains: key (opaque 8-char ID), name, source.custom_type, render config,
   * json_schema, and display/visibility settings.
   *
   * Endpoint: GET /v4/api/proxy/dashboard-service/v1/dashboards/{dashboardId}/views/{viewId}
   */
  async getViewSchema(dashboardId: string, viewId: string) {
    const reads = this.dashboardReads;
    const res = reads ? await reads.view(dashboardId, viewId) : await this.request<{ data: Record<string, unknown> }>(
      apiPath`/v4/api/proxy/dashboard-service/v1/dashboards/${dashboardId}/views/${viewId}`,
    );
    const data = res?.data;
    if ((data?.global_id != null && data.global_id !== viewId) || (data?.dashboard_id != null && data.dashboard_id !== dashboardId)) {
      throw new Error("The service returned a different view or dashboard ID. Check the requested IDs.");
    }
    return readViewSchema(res);
  }

  /** Add a column to a validated schema without replacing the rest of its metadata. */
  async addDatabaseColumn(
    dashboardId: string,
    viewId: string,
    name: string,
    columnType: string,
    options?: {
      labels?: Array<{ name: string; color: string }>;
      multiSelect?: boolean;
      description?: string;
      expectedSchemaHash?: string;
    },
  ) {
    if (!name.trim()) throw new Error("Column name must not be blank.");
    return this.editSchema(dashboardId, viewId, options?.expectedSchemaHash, ({ items }) => {
      const key = randomId(8, COLUMN_KEY_CHARS);
      items.push(this.buildColumnDefinition(key, name, columnType, options));
      return { message: `Column "${name}" (${columnType}) added with key "${key}".`, column: { key, name, type: columnType } };
    });
  }

  async deleteDatabaseColumn(dashboardId: string, viewId: string, columnKey: string, expectedSchemaHash?: string) {
    return this.editSchema(dashboardId, viewId, expectedSchemaHash, ({ items }) => {
      const index = items.findIndex(item => item.key === columnKey);
      if (index < 0) throw new Error(`Column key "${columnKey}" is missing from the view.`);
      const [removed] = items.splice(index, 1);
      return { message: `Column "${removed.name}" (key: ${columnKey}) deleted.` };
    });
  }

  private async lookupTarget(dashboardId: string, viewId: string, key?: string) {
    const { columns } = await this.getViewSchema(dashboardId, viewId);
    const selected = key ? columns.find(column => column.key === key) :
      columns.find(column => column.type === "string") ?? columns[0];
    if (!selected) throw new Error("No matching column in the target view. Check get_database_schema.");
    return selected.key;
  }

  async addRelationColumn(
    dashboardId: string, viewId: string, name: string, targetDashboardId: string, targetViewId: string,
    options?: { relationType?: "many_to_many" | "one_to_many" | "many_to_one"; expectedSchemaHash?: string },
  ) {
    if (!name.trim()) throw new Error("Column name must not be blank.");
    return this.editSchema(dashboardId, viewId, options?.expectedSchemaHash, async ({ items }) => {
      // Validate both views before creating anything. Source is the linked table, target owns the column (COR-20).
      const itemKey = await this.lookupTarget(targetDashboardId, targetViewId);
      const relationType = options?.relationType ?? "many_to_many";
      const key = randomId(8, COLUMN_KEY_CHARS);
      const response = await this.request<unknown>("/v4/api/proxy/dashboard-service/v1/relations", {
        method: "POST",
        body: JSON.stringify({
          source_dashboard_id: targetDashboardId, target_dashboard_id: dashboardId, relation_type: relationType,
        }),
      });
      const relationId = gatePayload(response).global_id;
      if (typeof relationId !== "string" || !relationId || (response && typeof response === "object" && "success" in response && response.success === false)) {
        throw new Error("Relation creation was not confirmed. Inspect list_database_relations before retrying.");
      }
      items.push(this.linkedColumn(key, name, true, {
        relation_id: relationId, dashboard_id: targetDashboardId, view_id: targetViewId,
        item_key: itemKey, reverse: false, relation_type: relationType,
      }));
      return {
        message: `Relation column "${name}" added with key "${key}", linked to dashboard ${targetDashboardId}.`,
        column: { key, name, type: "relation" }, relationId,
      };
    });
  }

  async addLookupColumn(
    dashboardId: string, viewId: string, name: string, relationColumnKey: string, lookupFieldKey?: string, expectedSchemaHash?: string,
  ) {
    if (!name.trim()) throw new Error("Column name must not be blank.");
    return this.editSchema(dashboardId, viewId, expectedSchemaHash, async ({ items }) => {
      const column = items.find(item => item.key === relationColumnKey);
      const parsed = z.array(z.looseObject({
        dashboard_id: z.string().min(1), view_id: z.string().min(1), relation_id: z.string().min(1),
        relation_type: z.string().min(1), reverse: z.boolean().default(false),
      })).length(1).safeParse(column?.source?.relations);
      if (!parsed.success) throw new Error(`Column "${relationColumnKey}" must contain exactly one complete relation.`);
      const relation = parsed.data[0];
      const itemKey = await this.lookupTarget(relation.dashboard_id, relation.view_id, lookupFieldKey);
      const key = randomId(8, COLUMN_KEY_CHARS);
      items.push(this.linkedColumn(key, name, false, { ...relation, item_key: itemKey }));
      return { message: `Lookup column "${name}" added with key "${key}".`, column: { key, name, type: "lookup" } };
    });
  }

  private linkedColumn(key: string, name: string, selectable: boolean, relation: Record<string, unknown>): SchemaItem {
    return {
      key, name,
      description: selectable ? "A custom short text field" : "A lookup field",
      group_ids: ["lookup"],
      source: { _type_lookup: true, type: "lookup", selectable, relations: [relation] },
      json_schema: {
        type: "array",
        items: {
          type: "object",
          required: ["value", "occurrences", "relation"],
          properties: {
            value: { type: "string" },
            relation: {
              type: "object",
              required: ["relationId", "dashboardId", "viewId", "itemKey", "reverse", "relationType"],
              properties: {
                viewId: { type: "string" },
                itemKey: { type: "string" },
                reverse: { type: "boolean" },
                relationId: { type: "string" },
                dashboardId: { type: "string" },
                relationType: { type: "string" },
              },
            },
            errorCode: { type: "string" },
            occurrences: { type: "number" },
          },
          additionalProperties: true,
        },
      },
      render: {
        is_lookup: true, edit_type: "string-single-line",
        type: "string", _type_string: true,
        text_wrap: "truncate", multi_line: false,
      },
      hidden: false,
      readonly: !selectable,
      unique: false,
      required: false,
      async: false,
      index: {
        fields: [{ path: "$['{key}']", type: "TEXT", alias: "{key}", options: { sortable: true } }],
        enabled: true, conditions: "text",
      },
      show_mode: { detailed: true, dashboard: true },
      metadata: {},
    };
  }

  /**
   * Build a FuseBase-compatible column definition for a given type.
   * Based on the schema structure discovered from view detail responses.
   */
  private buildColumnDefinition(
    key: string,
    name: string,
    columnType: string,
    options?: {
      labels?: Array<{ name: string; color: string }>;
      multiSelect?: boolean;
      description?: string;
    },
  ): SchemaItem {
    const base = {
      key,
      name,
      description: options?.description ?? `A custom ${columnType} field`,
      group_ids: ["custom"],
      hidden: false,
      readonly: false,
      unique: false,
      required: false,
      async: false,
      show_mode: { detailed: true, dashboard: true },
      metadata: {},
    };

    switch (columnType) {
      case "string":
      case "text":
        return {
          ...base,
          source: { _type_custom: true, type: "custom", custom_type: "string" },
          json_schema: { type: "string" },
          render: {
            is_lookup: false, edit_type: "string-single-line",
            type: "string", _type_string: true,
            text_wrap: "truncate", multi_line: false,
          },
          index: {
            fields: [{ path: `$['{key}']`, type: "TEXT", alias: "{key}", options: { sortable: true } }],
            enabled: true, conditions: "text",
          },
        };

      case "multiline":
      case "description":
        return {
          ...base,
          source: { _type_custom: true, type: "custom", custom_type: "string" },
          json_schema: { type: "string" },
          render: {
            is_lookup: false, edit_type: "string-multi-line",
            type: "string", _type_string: true,
            text_wrap: "wrap", multi_line: true,
          },
          index: {
            fields: [{ path: `$['{key}']`, type: "TEXT", alias: "{key}", options: { sortable: true } }],
            enabled: true, conditions: "text",
          },
        };

      case "number":
        return {
          ...base,
          source: { _type_custom: true, type: "custom", custom_type: "number" },
          json_schema: { type: "number" },
          render: {
            is_lookup: false, edit_type: "number",
            type: "number", _type_number: true,
          },
          index: {
            fields: [{ path: `$['{key}']`, type: "NUMERIC", alias: "{key}", options: { sortable: true } }],
            enabled: true, conditions: "number",
          },
        };

      case "date":
        return {
          ...base,
          source: { _type_custom: true, type: "custom", custom_type: "date" },
          json_schema: { type: "string", format: "date-time" },
          render: {
            is_lookup: false, edit_type: "date",
            type: "date", _type_date: true,
            date_render: "auto", date_format: "date",
            time_format: "24h", time_zone: "UTC",
          },
          index: {
            fields: [{
              path: `$['{key}_unix']`, type: "NUMERIC", alias: "{key}",
              source: { path: `$['{key}']`, transform_func: "ISOtoUnixTimestamp" },
              options: { sortable: true },
            }],
            enabled: true, conditions: "date",
          },
          transform: { func: "transformDate" },
        };

      case "multiselect":
      case "multi_select":
      case "multi-select":
        return this.buildColumnDefinition(key, name, "select", { ...options, multiSelect: true });

      case "label":
      case "status":
      case "select":
        return {
          ...base,
          source: { _type_custom: true, type: "custom", custom_type: "label" },
          json_schema: { type: "array", items: { type: "string" } },
          render: {
            is_lookup: false, edit_type: "label",
            type: "label", _type_label: true,
            multi_select: options?.multiSelect ?? false,
            labels: (options?.labels ?? [
              { nanoid: this.nanoid(), name: "Option 1", color: "gray" },
              { nanoid: this.nanoid(), name: "Option 2", color: "purple" },
              { nanoid: this.nanoid(), name: "Option 3", color: "green" },
            ]).map((l) => ({ nanoid: this.nanoid(), ...l })),
          },
          index: {
            fields: [{ path: `$['{key}'][*]`, type: "TAG", alias: "{key}", options: { sortable: true } }],
            enabled: true, conditions: "label",
          },
        };

      case "checkbox":
      case "boolean":
        return {
          ...base,
          source: { _type_custom: true, type: "custom", custom_type: "boolean" },
          json_schema: { type: "boolean" },
          render: {
            is_lookup: false, edit_type: "boolean",
            type: "boolean", _type_boolean: true,
          },
          index: {
            fields: [{ path: `$['{key}']`, type: "TAG", alias: "{key}", options: { sortable: true } }],
            enabled: true, conditions: "checkbox",
          },
        };

      case "email":
        return {
          ...base,
          source: { _type_custom: true, type: "custom", custom_type: "email" },
          json_schema: { type: "string", format: "email" },
          render: {
            is_lookup: false, edit_type: "email",
            type: "email", _type_email: true,
          },
          index: {
            fields: [{ path: `$['{key}']`, type: "TEXT", alias: "{key}", options: { sortable: true } }],
            enabled: true, conditions: "text",
          },
        };

      case "phone":
        return {
          ...base,
          source: { _type_custom: true, type: "custom", custom_type: "phone" },
          json_schema: { type: "string" },
          render: {
            is_lookup: false, edit_type: "phone",
            type: "phone", _type_phone: true,
          },
          index: {
            fields: [{ path: `$['{key}']`, type: "TEXT", alias: "{key}", options: { sortable: true } }],
            enabled: true, conditions: "text",
          },
        };

      case "link":
      case "url":
        return {
          ...base,
          source: { _type_custom: true, type: "custom", custom_type: "link" },
          json_schema: { type: "string" },
          render: {
            is_lookup: false, edit_type: "link",
            type: "link", _type_link: true,
          },
          index: {
            fields: [{ path: `$['{key}']`, type: "TEXT", alias: "{key}", options: { sortable: true } }],
            enabled: true, conditions: "text",
          },
        };

      case "currency":
        return {
          ...base,
          source: { _type_custom: true, type: "custom", custom_type: "currency" },
          json_schema: { type: "number" },
          render: {
            is_lookup: false, edit_type: "currency",
            type: "currency", _type_currency: true,
            currency_code: "USD", currency_symbol: "$",
          },
          index: {
            fields: [{ path: `$['{key}']`, type: "NUMERIC", alias: "{key}", options: { sortable: true } }],
            enabled: true, conditions: "number",
          },
        };

      case "percent":
      case "percentage":
        return {
          ...base,
          source: { _type_custom: true, type: "custom", custom_type: "number" },
          json_schema: { type: "number" },
          render: {
            is_lookup: false, edit_type: "number",
            type: "number", _type_number: true,
            format: "percent",
          },
          index: {
            fields: [{ path: `$['{key}']`, type: "NUMERIC", alias: "{key}", options: { sortable: true } }],
            enabled: true, conditions: "number",
          },
        };

      case "files":
        return {
          ...base,
          source: { _type_custom: true, type: "custom", custom_type: "files" },
          json_schema: {
            type: "object",
            required: ["context", "files"],
            properties: {
              files: { type: "array", items: { type: "object", required: ["name", "url"], properties: { url: { type: "string" }, name: { type: "string" }, size: { type: "number" }, type: { type: "string" } } } },
              context: { type: "object", required: ["workspaceId", "target"], properties: { workspaceId: { type: "string" }, target: { type: "string" } } },
            },
          },
          render: {
            is_lookup: false, edit_type: "files",
            type: "files", _type_files: true,
          },
          transform: { func: "enrichFileContext" },
        };

      case "user":
      case "assignee":
        return {
          ...base,
          source: { _type_custom: true, type: "custom", custom_type: "assignee" },
          json_schema: { type: "array", items: { type: "string" } },
          render: {
            is_lookup: false, edit_type: "assignee",
            type: "assignee", _type_assignee: true,
            multi_select: options?.multiSelect ?? false,
          },
          index: {
            fields: [{ path: `$['{key}'][*]`, type: "TAG", alias: "{key}", options: { sortable: true } }],
            enabled: true, conditions: "array",
          },
        };

      case "subtable":
      case "child-table-link":
        return {
          ...base,
          source: {
            _type_custom: true, type: "custom", custom_type: "child-table-link",
            template: { search_in_template_org: true },
            default_representation_template_id: "table",
          },
          json_schema: {
            type: "object",
            properties: {
              title: { type: "string" },
              childTableId: { type: ["string", "null"] },
              childTableViewId: { type: ["string", "null"] },
            },
          },
          render: {
            is_lookup: false, edit_type: "child-table-link",
            type: "child-table-link", _type_child_table_link: true,
            required: true,
          },
          index: {
            fields: [{ path: "$['{key}'].title", type: "TEXT", alias: "{key}", options: { sortable: true } }],
            enabled: true, conditions: "text",
          },
        };

      default:
        throw new Error(`Unsupported column type "${columnType}". Use the types listed by add_database_column.`);
    }
  }

  /** Generate a short nanoid-style ID for label items */
  private nanoid(length = 8): string {
    return randomId(length);
  }

  /**
   * Update a single cell value in a database row.
   *
   * Automatically resolves friendly column name to opaque item_key and uses
   * canonical batchPutDashboardData with create_new_row: false.
   */
  async updateDatabaseCell(
    dashboardId: string,
    viewId: string,
    rowUuid: string,
    columnKeyOrName: string,
    value: unknown,
  ): Promise<{ success: boolean; message: string; data?: unknown }> {
    const mapping = await this.getViewSchema(dashboardId, viewId);
    const colDef = resolveColumn(mapping.columns, columnKeyOrName);
    if (!colDef) throw new Error(`Unknown column "${columnKeyOrName}". Use get_database_schema to check the view and column key.`);
    const effectiveKey = colDef.key;
    const effectiveValue = cellValue(colDef, value);

    const res = await this.batchPutDashboardData(dashboardId, viewId, [
      {
        create_new_row: false,
        root_index_value: rowUuid,
        values: [{ item_key: effectiveKey, value: effectiveValue }],
      },
    ]);

    if (res?.success === false || res?.error) {
      throw new Error(`Cell update was rejected: ${publicErrorMessage(res?.message ?? res?.error ?? "unknown error")}`);
    }
    return {
      success: true,
      message: `Cell updated for row ${rowUuid}, column ${effectiveKey}`,
      data: res,
    };
  }

  /**
   * Get rows from a database view, formatted for easy agent consumption.
   *
   * Optionally resolves opaque column keys to human-readable names via schema.
   *
   * Each row includes:
   *   - rowUuid: the row's unique ID (the `root_index_value` field)
   *   - cells: flat map of { columnKey: value }
   *   - namedCells: flat map of { "Column Name": value } (when resolveNames is true)
   */
  async getDatabaseRows(
    dashboardId: string,
    viewId: string,
    options: DataOptions & { resolveNames?: boolean } = {},
  ): Promise<{
    rows: Array<{
      rowUuid: string;
      cells: Record<string, unknown>;
      namedCells?: Record<string, unknown>;
    }>;
    columnKeys: string[];
    nextPage: number | null;
    columns?: Array<{ key: string; name: string; type: string }>;
    meta: { total: number; page: number; limit: number; total_pages: number; paginationSource?: "returned_rows" };
  }> {
    const raw = await this.getDatabaseData(dashboardId, viewId, options);
    let columns: DashboardViewColumn[] = [];
    if (options.resolveNames !== false) {
      try {
        columns = (await this.getViewSchema(dashboardId, viewId)).columns;
      } catch {
        // A view may permit row reads without schema access. Preserve raw keys.
      }
    }
    return formatRows(raw, columns, options);
  }

  // === Gate Isolated SQL Store Methods ===

  /** List all isolated SQL stores in the organization */
  async listIsolatedStores(orgId?: string): Promise<IsolatedStore[]> {
    const org = orgId || this.orgId;
    if (this.gateBridge?.hasGate) {
      const res = await this.gateBridge.toolCall("listIsolatedStores", { orgId: org });
      return sqlStores(res);
    }
    return this.request<IsolatedStore[]>(
      apiPath`/v4/api/proxy/gate-service/v1/orgs/${org}/isolated-stores`,
    );
  }

  /** Create an isolated PostgreSQL database */
  async createIsolatedStore(
    alias: string,
    options?: {
      engine?: string;
      storeType?: string;
      orgId?: string;
      sourceType?: string;
      sourceId?: string;
    },
  ): Promise<IsolatedStore> {
    const org = options?.orgId || this.orgId;
    if (Boolean(options?.sourceType) !== Boolean(options?.sourceId)) throw new Error("Set sourceType and sourceId together.");
    if (this.gateBridge?.hasGate) {
      // Gate rejects org-sourced stores for token-managed calls ("must use sourceType
      // 'app'"), so default the source to the app the token was issued for.
      let source = { sourceType: options?.sourceType ?? "org", sourceId: options?.sourceId ?? org };
      if (!options?.sourceType) {
        const who = await this.gateBridge.whoami("gate");
        const scopes: Array<{ scope_type?: string; scope_id?: string }> = who?.auth?.scopes ?? [];
        const apps = scopes.filter(scope => scope.scope_type === "client" && scope.scope_id);
        if (apps.length > 1) throw new Error("Multiple application scopes are available. Specify sourceType='app' and sourceId.");
        const appScope = apps[0];
        if (appScope?.scope_id) source = { sourceType: "app", sourceId: appScope.scope_id };
      }
      // Gate SDK contract: orgId is a path param; the store fields go in body (COR-24).
      const res = await this.gateBridge.toolCall("createIsolatedStore", {
        orgId: org,
        body: {
          alias,
          storeType: options?.storeType ?? "sql",
          engine: options?.engine ?? "postgres",
          source,
        },
      });
      return sqlStore(res);
    }
    return this.request<IsolatedStore>(
      apiPath`/v4/api/proxy/gate-service/v1/orgs/${org}/isolated-stores`,
      {
        method: "POST",
        body: JSON.stringify({
          alias,
          engine: options?.engine ?? "postgres",
          storeType: options?.storeType ?? "sql",
          source: {
            sourceType: options?.sourceType ?? "org",
            sourceId: options?.sourceId ?? org,
          },
        }),
      },
    );
  }

  /** Query an isolated SQL store (read-only SELECT) */
  async queryIsolatedStoreSql(
    storeId: string,
    sql: string,
    params: unknown[] = [],
    stage: "dev" | "prod" = "prod",
  ): Promise<IsolatedStoreSqlResult> {
    if (this.gateBridge?.hasGate) {
      const res = await this.gateBridge.toolCall("queryIsolatedStoreSql", {
        orgId: this.orgId,
        storeId,
        stage,
        body: {
          sql,
          params: params && params.length > 0 ? params : null,
        },
      });
      return sqlQuery(res);
    }
    return this.request<IsolatedStoreSqlResult>(
      apiPath`/v4/api/proxy/gate-service/v1/isolated-stores/${storeId}/sql/query`,
      {
        method: "POST",
        body: JSON.stringify({ sql, params, stage }),
      },
    );
  }

  /** Execute a DML statement in an isolated SQL store (INSERT/UPDATE/DELETE) */
  async executeIsolatedStoreSql(
    storeId: string,
    sql: string,
    params: unknown[] = [],
    stage: "dev" | "prod" = "prod",
    confirm: boolean = false,
  ): Promise<{ rowCount: number; message?: string }> {
    if (this.gateBridge?.hasGate) {
      const res = await this.gateBridge.toolCall("executeIsolatedStoreSql", {
        orgId: this.orgId,
        storeId,
        stage,
        ...(confirm ? { confirm: true } : {}),
        body: {
          sql,
          params: params && params.length > 0 ? params : null,
        },
      });
      return sqlExecution(res);
    }
    if (!confirm) throw new Error("Executing SQL requires confirm=true after reviewing the statement and target stage.");
    return this.request<{ rowCount: number; message?: string }>(
      apiPath`/v4/api/proxy/gate-service/v1/isolated-stores/${storeId}/sql/execute`,
      {
        method: "POST",
        body: JSON.stringify({ sql, params, stage }),
      },
    );
  }

  /** List tables in an isolated SQL store */
  async listIsolatedStoreSqlTables(
    storeId: string,
    stage: "dev" | "prod" = "prod",
  ): Promise<Array<{ tableName: string; schema?: string }>> {
    if (this.gateBridge?.hasGate) {
      const res = await this.gateBridge.toolCall("listIsolatedStoreSqlTables", {
        orgId: this.orgId,
        storeId,
        stage,
      });
      return sqlTables(res);
    }
    return this.request<Array<{ tableName: string; schema?: string }>>(
      apiPath`/v4/api/proxy/gate-service/v1/isolated-stores/${storeId}/sql/tables` + `?stage=${encodeURIComponent(stage)}`,
    );
  }

  /** Select rows using structured parameters */
  async selectIsolatedStoreSqlRows(
    storeId: string,
    table: string,
    options?: SqlConditions & {
      limit?: number;
      offset?: number;
      order?: string[];
      stage?: "dev" | "prod";
    },
  ): Promise<{ rows: Array<Record<string, unknown>>; total?: number }> {
    if (this.gateBridge?.hasGate) {
      const filters = gateFilters(options ?? {});
      const sort = options?.order?.map((o) => {
        const parts = o.trim().split(/\s+/);
        if (!parts[0] || parts.length > 2 || (parts[1] && !/^(asc|desc)$/i.test(parts[1]))) {
          throw new Error("Use a column name optionally followed by ASC or DESC in order.");
        }
        return {
          column: parts[0],
          direction: (parts[1]?.toLowerCase() === "desc" ? "desc" : "asc") as "asc" | "desc",
        };
      }) || null;

      const res = await this.gateBridge.toolCall("selectIsolatedStoreSqlRows", {
        orgId: this.orgId,
        storeId,
        stage: options?.stage ?? "prod",
        body: {
          tableName: table,
          limit: options?.limit ?? 100,
          offset: options?.offset ?? 0,
          filters,
          sort,
        },
      });
      return sqlSelection(res, options?.offset ?? 0, options?.limit ?? 100);
    }
    if (options?.filters) throw new Error("Operator filters require Gate. A web session supports equality using where.");
    return this.request<{ rows: Array<Record<string, unknown>>; total?: number }>(
      apiPath`/v4/api/proxy/gate-service/v1/isolated-stores/${storeId}/sql/select`,
      {
        method: "POST",
        body: JSON.stringify({
          table,
          where: options?.where,
          limit: options?.limit ?? 100,
          offset: options?.offset ?? 0,
          order: options?.order,
          stage: options?.stage ?? "prod",
        }),
      },
    );
  }

  /** Insert a single row into an isolated SQL store */
  async insertIsolatedStoreSqlRow(
    storeId: string,
    table: string,
    row: Record<string, unknown>,
    stage: "dev" | "prod" = "prod",
  ): Promise<{ success: boolean; row?: Record<string, unknown> }> {
    checkRows([row]);
    if (this.gateBridge?.hasGate) {
      const res = await this.gateBridge.toolCall("insertIsolatedStoreSqlRow", {
        orgId: this.orgId,
        storeId,
        stage,
        body: {
          tableName: table,
          values: row,
          returning: ["*"],
        },
      });
      return sqlInsert(res, 1);
    }
    return this.request<{ success: boolean; row?: Record<string, unknown> }>(
      apiPath`/v4/api/proxy/gate-service/v1/isolated-stores/${storeId}/sql/insert`,
      {
        method: "POST",
        body: JSON.stringify({ table, row, stage }),
      },
    );
  }

  /** Batch insert rows into an isolated SQL store */
  async batchInsertIsolatedStoreSqlRows(
    storeId: string,
    table: string,
    rows: Array<Record<string, unknown>>,
    stage: "dev" | "prod" = "prod",
  ): Promise<{ success: boolean; insertedCount: number }> {
    checkRows(rows);
    if (this.gateBridge?.hasGate) {
      const res = await this.gateBridge.toolCall("batchInsertIsolatedStoreSqlRows", {
        orgId: this.orgId,
        storeId,
        stage,
        body: {
          tableName: table,
          rows,
          returning: ["*"],
        },
      });
      return sqlInsert(res, rows.length);
    }
    return this.request<{ success: boolean; insertedCount: number }>(
      apiPath`/v4/api/proxy/gate-service/v1/isolated-stores/${storeId}/sql/batch-insert`,
      {
        method: "POST",
        body: JSON.stringify({ table, rows, stage }),
      },
    );
  }

  async getIsolatedStoreSqlMigrationStatus(
    storeId: string, bundle: Record<string, unknown>, stage: "dev" | "prod", lock: MigrationLock = {},
  ) {
    if (!this.gateBridge?.hasGate) throw new Error("Migration history requires a Gate token.");
    const body = { bundle: migrationBundle.parse(bundle), ...lock };
    const response = await this.gateBridge.toolCall("getIsolatedStoreSqlMigrationStatus", {
      orgId: this.orgId, storeId, stage, body,
    });
    return migrationStatus(response);
  }

  /** Verify the same bundle against the journal immediately before applying. Never replay a failed migration. */
  async applyIsolatedStoreSqlMigrations(
    storeId: string, bundle: Record<string, unknown>, stage: "dev" | "prod",
    dryRun = true, confirm = false, lock: MigrationLock = {},
  ): Promise<IsolatedStoreMigrationResult> {
    const validated = migrationBundle.parse(bundle);
    if (!dryRun && !confirm) throw new Error("Applying migrations requires confirm=true after reviewing the preview.");
    if (this.gateBridge?.hasGate) {
      if (!dryRun) {
        const status = await this.getIsolatedStoreSqlMigrationStatus(storeId, validated, stage, lock);
        if (!status.canApply || status.isDrifted || status.requiresBaselineAdoption) {
          throw new Error("The migration journal does not match the supplied bundle. Inspect get_isolated_sql_migration_status before applying.");
        }
        if ((lock.expectedLastAppliedVersion !== undefined && lock.expectedLastAppliedVersion !== status.expectedLastAppliedVersion) ||
            (lock.expectedLastAppliedChecksum !== undefined && lock.expectedLastAppliedChecksum !== status.expectedLastAppliedChecksum)) {
          throw new Error("The migration journal changed since the preview. Check status again.");
        }
        lock = { expectedLastAppliedVersion: status.expectedLastAppliedVersion, expectedLastAppliedChecksum: status.expectedLastAppliedChecksum };
      }
      const response = await this.gateBridge.toolCall("applyIsolatedStoreSqlMigrations", {
        orgId: this.orgId, storeId, stage, ...(confirm ? { confirm: true } : {}),
        body: { bundle: validated, dryRun, ...lock },
      });
      return migrationReceipt(response);
    }
    if (!dryRun || lock.expectedLastAppliedVersion !== undefined || lock.expectedLastAppliedChecksum !== undefined) {
      throw new Error("Applying migrations with journal verification requires a Gate token.");
    }
    return this.request<IsolatedStoreMigrationResult>(
      apiPath`/v4/api/proxy/gate-service/v1/isolated-stores/${storeId}/sql/migrations/apply`,
      { method: "POST", body: JSON.stringify({ bundle: validated, stage, dryRun }) },
    );
  }

  // === Gate Token Management Methods ===

  /** List API tokens belonging to the organization / user */
  async listTokens(query?: {
    scope_type?: string;
    scope_id?: string;
    token_source?: string;
    include_expired?: boolean;
    page?: number;
    limit?: number;
  }): Promise<unknown> {
    if (this.gateBridge?.hasGate) {
      return this.gateBridge.toolCall("listTokens", query || {});
    }
    throw new Error("Token management requires Gate MCP bridge. Configure FUSEBASE_GATE_TOKEN or FUSEBASE_TOKEN.");
  }

  /** Create a new API token with specified scopes and permissions */
  async createToken(params: {
    name: string;
    scopes?: Array<{ scope_type: string; scope_id: string }>;
    permissions: string[];
    resource_scope?: {
      allow?: Array<{ resource_type: string; ids: string[] }>;
      deny?: Array<{ resource_type: string; ids: string[] }>;
    };
    expires_at?: string | null;
  }): Promise<unknown> {
    if (this.gateBridge?.hasGate) {
      const identity = await this.gateBridge.getIdentity();
      const orgId = identity.orgId?.trim();
      if (!orgId || (this.orgId && orgId !== this.orgId)) {
        throw new Error("Cannot verify the target organization for token creation. Check the active Gate profile.");
      }
      const effectiveScopes = params.scopes && params.scopes.length > 0
        ? params.scopes
        : [{ scope_type: "org", scope_id: orgId }];
      if (effectiveScopes.some(scope => scope.scope_type === "org" && scope.scope_id !== orgId)) {
        throw new Error("The requested organization scope differs from the verified Gate organization.");
      }
      const effectiveResourceScope = params.resource_scope || {
        allow: [{ resource_type: "org", ids: [orgId] }],
      };

      const payload = {
        body: {
          name: params.name,
          scopes: effectiveScopes,
          permissions: params.permissions,
          resource_scope: effectiveResourceScope,
          expires_at: params.expires_at || null,
        },
      };
      return this.gateBridge.toolCall("createToken", payload);
    }
    throw new Error("Token creation requires Gate MCP bridge. Configure FUSEBASE_GATE_TOKEN or FUSEBASE_TOKEN.");
  }

  /** Look up details of a specific token by its ID */
  async getToken(tokenId: string): Promise<unknown> {
    if (this.gateBridge?.hasGate) {
      return this.gateBridge.toolCall("getToken", { tokenId });
    }
    throw new Error("Token lookup requires Gate MCP bridge. Configure FUSEBASE_GATE_TOKEN or FUSEBASE_TOKEN.");
  }

  /** Permanently revoke an API token */
  async revokeToken(tokenId: string): Promise<unknown> {
    if (this.gateBridge?.hasGate) {
      return this.gateBridge.toolCall("revokeToken", { tokenId });
    }
    throw new Error("Token revocation requires Gate MCP bridge. Configure FUSEBASE_GATE_TOKEN or FUSEBASE_TOKEN.");
  }

  /** List all permissions registered on the Gate platform */
  async listPermissionCatalog(): Promise<unknown> {
    if (this.gateBridge?.hasGate) {
      return this.gateBridge.toolCall("listPermissionCatalog", {});
    }
    throw new Error("Permission catalog lookup requires Gate MCP bridge. Configure FUSEBASE_GATE_TOKEN or FUSEBASE_TOKEN.");
  }

  /** Resolve required permissions for specific operations */
  async resolveOperationPermissions(operations: string[]): Promise<unknown> {
    if (this.gateBridge?.hasGate) {
      return this.gateBridge.toolCall("resolveOperationPermissions", { body: { operations } }, "gate", { applyDefaults: false });
    }
    throw new Error("Operation permission resolution requires Gate MCP bridge. Configure FUSEBASE_GATE_TOKEN or FUSEBASE_TOKEN.");
  }

  /** Query whoami on Gate or Dashboards gateway */
  async gateWhoami(target?: "gate" | "dashboards") {
    if (this.gateBridge?.isConfigured) return this.gateBridge.whoami(target);
    throw new Error("Identity lookup requires a Gate or Dashboards token.");
  }

  async getOrgLimits(): Promise<FusebaseOrgLimits> {
    return this.request<FusebaseOrgLimits>(
      apiPath`/v2/api/orgs/${this.orgId}/limits`,
    );
  }

  /** Get condensed usage summary */
  async getUsageSummary(): Promise<FusebaseUsageSummary> {
    return this.request<FusebaseUsageSummary>(
      apiPath`/v2/api/orgs/${this.orgId}/usageSummary`,
    );
  }

  /** List client portals */
  async listPortals(workspaceId?: string): Promise<FusebasePortal[]> {
    if (!this.cookie && this.gateBridge?.hasGate) return new GateDirectory(this.gateBridge, this.orgId).portals(workspaceId);
    if (workspaceId) {
      return this.request<FusebasePortal[]>(
        apiPath`/v1/portals/orgs/${this.orgId}/portals` + `?workspaceId=${encodeURIComponent(workspaceId)}`,
      );
    }
    return this.request<FusebasePortal[]>(
      apiPath`/v2/api/portal-service-proxy/v1/orgs/${this.orgId}/portals`,
    );
  }

  /** Get portal pages */
  async getPortalPages(
    workspaceId: string,
    noteId?: string,
    portalId?: string,
  ): Promise<FusebasePortalPage[]> {
    if ((!this.cookie || portalId) && this.gateBridge?.hasGate) {
      return new GateDirectory(this.gateBridge, this.orgId).content(workspaceId, noteId, portalId);
    }
    if (portalId) throw new Error("Selecting a specific portal by ID requires a Gate token.");
    const params = new URLSearchParams({ workspaceId });
    if (noteId) params.set("noteId", noteId);
    return this.request<FusebasePortalPage[]>(
      `/v4/api/portal/pages?${params.toString()}`,
    );
  }

  /** Create a new client portal for a workspace */
  async createPortal(
    workspaceId: string,
    name: string,
    domain?: string,
    options: { theme?: string; accessMode?: "open" | "email" | "invite-only" | "email-verified" } = {},
  ) {
    if (!domain?.trim()) throw new Error("Portal creation requires a full domain, e.g. qa-example.p.nimbusweb.me.");
    if (!this.gateBridge?.hasGate) throw new Error("Portal creation requires a Gate token. Configure FUSEBASE_GATE_TOKEN; the legacy web creation endpoint is no longer supported.");
    // Current v2 contract: domain and workspaceId belong in body, not nested
    // settings. Never retry a failed creation through the legacy endpoint.
    const result = await this.gateBridge.toolCall("createPortal", {
      orgId: this.orgId,
      body: { workspaceId, name, domain, ...options },
    }, "gate", { applyDefaults: false });
    // Keep only published portal metadata. Never send one-time setup credentials to the caller.
    const parsed = z.object({
      id: z.string().min(1).optional(), globalId: z.string().min(1).optional(), orgId: z.string().optional(),
      workspaceId: z.string().optional(), name: z.string().optional(), domain: z.string().optional(),
      status: z.string().optional(), createdAt: z.number().optional(), updatedAt: z.number().optional(),
    }).safeParse(gateItem(result, "portal") ?? gatePayload(result));
    if (!parsed.success || !(parsed.data.id || parsed.data.globalId) ||
        (parsed.data.orgId && parsed.data.orgId !== this.orgId) ||
        (parsed.data.workspaceId && parsed.data.workspaceId !== workspaceId) ||
        (parsed.data.domain && parsed.data.domain.toLowerCase() !== domain.toLowerCase())) {
      throw new Error("Portal creation was not confirmed. Check list_portals before retrying.");
    }
    return parsed.data;
  }

  /** Get detailed portal record by portal ID, global ID, or workspace ID */
  async getPortal(idOrWorkspaceId: string): Promise<FusebasePortal> {
    const portals = await this.listPortals();
    const matches = portals.filter(
      (p) =>
        String(p.id) === idOrWorkspaceId ||
        p.globalId === idOrWorkspaceId ||
        p.workspaceId === idOrWorkspaceId,
    );
    if (matches.length > 1) throw new Error("Several portals match this ID. Use the unique portal ID from list_portals.");
    const portal = matches[0];
    if (!portal) {
      throw new Error(`Portal "${idOrWorkspaceId}" not found in organization.`);
    }
    if (!this.cookie && this.gateBridge?.hasGate) {
      return new GateDirectory(this.gateBridge, this.orgId).portal(String(portal.id), String(portal.workspaceId));
    }
    return portal;
  }

  /** Check if portal feature is available for organization */
  async checkPortalAvailability(): Promise<boolean> {
    const res = await this.request<unknown>(apiPath`/v1/portals/orgs/${this.orgId}/available`);
    if (typeof res === "boolean") return res;
    if (res === "true" || res === "false") return res === "true";
    if (res && typeof res === "object" && "available" in res && typeof res.available === "boolean") return res.available;
    throw new Error("Portal availability could not be determined from the response.");
  }

  /** Get portal UI theme, colors, hero greeting banner, and sidebar options */
  async getPortalTheme(options: {
    workspaceId?: string;
    portalId?: string;
    portalDomain?: string;
  }): Promise<unknown> {
    if (!this.cookie && this.gateBridge?.hasGate) return new GateDirectory(this.gateBridge, this.orgId).theme(options);
    const params = new URLSearchParams();
    if (options.workspaceId) params.append("workspaceId", options.workspaceId);
    if (options.portalId) params.append("portalId", options.portalId);
    if (options.portalDomain) params.append("portalDomain", options.portalDomain);
    return this.request<unknown>(
      `/v2/api/portal-service-proxy/v1/contents?${params.toString()}`,
    );
  }

  /** Get workspace client portal navigation tree and entities */
  async getPortalNavigationMenu(workspaceId: string): Promise<unknown> {
    if (!this.cookie && this.gateBridge?.hasGate) return this.getPortalPages(workspaceId);
    return this.request<unknown>(apiPath`/v2/api/workspaces/${workspaceId}/portal`);
  }

  /** Get workspace client portal resolution object (portal ID, global ID, domain) */
  async getWorkspacePortal(workspaceId: string): Promise<unknown> {
    if (!this.cookie && this.gateBridge?.hasGate) {
      return new GateDirectory(this.gateBridge, this.orgId).findPortal({ workspaceId });
    }
    return this.request<unknown>(
      apiPath`/v2/api/portal-service-proxy/v1/workspaces/${workspaceId}/portals`,
    );
  }

  /**
   * Publish or unpublish a page to the client portal. The upsert endpoint takes camelCase
   * fields: the snake_case `is_portal_share` sent before was silently ignored (COR-29).
   */
  async setPagePortalShare(
    workspaceId: string,
    pageId: string,
    isPortalShare: boolean,
  ): Promise<unknown> {
    return this.request<unknown>(
      apiPath`/v2/api/workspaces/${workspaceId}/notes/${pageId}/upsert`,
      {
        method: "POST",
        body: JSON.stringify({ note: { isPortalShare } }),
      },
    );
  }

  /** Get org feature flags */
  async getOrgFeatures(): Promise<FusebaseOrgFeature[]> {
    return this.request<FusebaseOrgFeature[]>(
      apiPath`/v1/organizations/${this.orgId}/features`,
    );
  }

  // ─── Automations (ActivePieces) ────────────────────────────────

  /** List automation flows for a project (auto-resolves projectId) */
  async listAutomationFlows(projectId?: string, cursor?: string): Promise<unknown> {
    const auth = await this.ensureAutomationAuth();
    const effectiveProjectId = projectId || auth.projectId;
    const qs = new URLSearchParams();
    if (effectiveProjectId) qs.set("projectId", effectiveProjectId);
    if (cursor) qs.set("cursor", cursor);
    return this.request<unknown>(`/automation/api/v1/flows${qs.size ? "?" + qs : ""}`);
  }

  /** Get details of a specific automation flow */
  async getAutomationFlow(flowId: string): Promise<unknown> {
    return this.request<unknown>(apiPath`/automation/api/v1/flows/${flowId}`);
  }

  /** List recent automation flow runs */
  async listFlowRuns(projectId?: string, limit = 20, runId?: string): Promise<unknown> {
    if (runId) {
      const run = await this.request<Record<string, unknown>>(apiPath`/automation/api/v1/flow-runs/${runId}`);
      // FuseBase's fork returns run metadata separately from the execution output file.
      // Other ActivePieces versions already populate steps on the run response.
      if (!run.steps && typeof run.logsFileId === "string" && run.logsFileId) {
        const raw = await this.request<unknown>(apiPath`/automation/api/v1/files/${run.logsFileId}`);
        const logs = (typeof raw === "string" ? JSON.parse(raw) : raw) as { executionState?: { steps?: unknown } };
        if (!logs?.executionState?.steps) throw new Error("Automation execution log does not contain step outputs");
        return { ...run, steps: logs.executionState.steps };
      }
      return run;
    }
    const auth = await this.ensureAutomationAuth();
    const effectiveProjectId = projectId || auth.projectId;
    const params = new URLSearchParams({ limit: String(limit) });
    if (effectiveProjectId) params.set("projectId", effectiveProjectId);
    return this.request<unknown>(`/automation/api/v1/flow-runs?${params.toString()}`);
  }

  /** List available automation pieces/connectors */
  async listAutomationPieces(): Promise<unknown> {
    return this.request<unknown>("/automation/api/v1/pieces");
  }

  /** Create a new automation flow (auto-resolves projectId) */
  async createAutomationFlow(
    displayName: string,
    folderId?: string,
    projectId?: string,
  ): Promise<unknown> {
    const auth = await this.ensureAutomationAuth();
    const effectiveProjectId = projectId || auth.projectId;
    const body: Record<string, unknown> = { displayName, projectId: effectiveProjectId };
    if (folderId) body.folderId = folderId;
    return this.request<unknown>("/automation/api/v1/flows", {
      method: "POST",
      body: JSON.stringify(body),
    });
  }

  /** Update an existing automation flow (ActivePieces request wrapper) */
  async updateAutomationFlow(
    flowId: string,
    operation: {
      type: "CHANGE_STATUS" | "CHANGE_NAME" | "UPDATE_TRIGGER" | "ADD_ACTION" | "UPDATE_ACTION" | "LOCK_AND_PUBLISH";
      status?: "ENABLED" | "DISABLED";
      displayName?: string;
      request?: Record<string, unknown>;
    },
  ): Promise<unknown> {
    if (operation.type === "CHANGE_NAME" && !operation.displayName) throw new Error("CHANGE_NAME requires displayName");
    if (operation.type === "CHANGE_STATUS" && !operation.status) throw new Error("CHANGE_STATUS requires status");
    if (["UPDATE_TRIGGER", "ADD_ACTION", "UPDATE_ACTION"].includes(operation.type) && !operation.request) {
      throw new Error(`${operation.type} requires request`);
    }
    const requestPayload = operation.type === "CHANGE_NAME"
      ? { displayName: operation.displayName }
      : operation.type === "CHANGE_STATUS" ? { status: operation.status } : operation.request ?? {};
    return this.request<unknown>(apiPath`/automation/api/v1/flows/${flowId}`, {
      method: "POST",
      body: JSON.stringify({
        type: operation.type,
        request: requestPayload,
      }),
    });
  }

  /** Delete an automation flow */
  async deleteAutomationFlow(flowId: string): Promise<unknown> {
    return this.request<unknown>(apiPath`/automation/api/v1/flows/${flowId}`, {
      method: "DELETE",
    });
  }

  /** Test-run or trigger an automation flow with a test payload */
  async triggerAutomationFlow(
    flowId: string,
    payload: Record<string, unknown> = {},
  ): Promise<unknown> {
    return this.request<unknown>(apiPath`/automation/api/v1/flows/${flowId}/runs`, {
      method: "POST",
      body: JSON.stringify({ payload }),
    }).catch(async (err) => {
      // Fallback to webhook trigger endpoint, but only if the first trigger provably didn't run.
      if (!isSafeToRetryElsewhere(err)) throw err;
      return this.request<unknown>(apiPath`/automation/api/v1/webhooks/${flowId}`, {
        method: "POST",
        body: JSON.stringify(payload),
      });
    });
  }

  /** Get ActivePieces automation platform configuration and feature flags */
  async getAutomationFlags(): Promise<unknown> {
    return this.request<unknown>("/automation/api/v1/flags");
  }

  /** List automation workflow folders */
  async listAutomationFolders(cursor?: string): Promise<{
    data: Array<{
      id: string;
      projectId: string;
      displayName: string;
      color?: string;
      created: string;
      updated: string;
    }>;
  }> {
    return this.request(`/automation/api/v1/folders${cursor ? "?cursor=" + encodeURIComponent(cursor) : ""}`);
  }

  /**
   * Create an automation workflow folder in ActivePieces.
   * Endpoint: POST /automation/api/v1/folders
   */
  async createAutomationFolder(
    displayName: string,
    color: string = "teal",
  ): Promise<{
    id: string;
    projectId: string;
    displayName: string;
    color: string;
    created: string;
    updated: string;
  }> {
    return this.request("/automation/api/v1/folders", {
      method: "POST",
      body: JSON.stringify({ displayName, color }),
    });
  }

  /**
   * Delete an automation workflow folder in ActivePieces.
   * Endpoint: DELETE /automation/api/v1/folders/{folderId}
   */
  async deleteAutomationFolder(folderId: string): Promise<void> {
    await this.request(apiPath`/automation/api/v1/folders/${folderId}`, {
      method: "DELETE",
    });
  }

  /** Get current ActivePieces automation user profile */
  async getAutomationUser(): Promise<{
    id: string;
    email: string;
    firstName: string;
    lastName: string;
    [key: string]: unknown;
  }> {
    return this.request("/automation/api/v1/users/me");
  }

  // ─── Portal Clients & Magic Links ────────────────────────────

  /** List invited portal clients and members */
  async listPortalClients(portalId?: string): Promise<unknown> {
    if (this.gateBridge?.hasGate) {
      const directory = new GateDirectory(this.gateBridge, this.orgId);
      if (portalId) {
        const portal = await this.getPortal(portalId);
        if (typeof portal.workspaceId !== "string" || !portal.workspaceId) throw new Error("Portal returned no workspace ID.");
        return directory.clients(portal.workspaceId);
      }
      if (!this.cookie) return (await directory.users()).filter(user => user.role === "client");
    }
    const qs = portalId ? `?portalId=${encodeURIComponent(portalId)}` : "";
    return this.request<unknown>(
      apiPath`/v2/api/orgs/${this.orgId}/portalClients` + qs,
    ).catch(async (error) => {
      // Org-wide membership is not evidence of access to a particular portal.
      if (portalId) throw error;
      // Fallback: query org members filtered by role client
      const members = await this.getOrgMembers();
      return members.filter(m => m.role === "client" || ("userRole" in m && m.userRole === "client"));
    });
  }

  /** Invite a customer with client role to a portal */
  async invitePortalClient(
    portalId: string,
    email: string,
    name?: string,
    options?: { isFullAccess: boolean },
  ) {
    if (typeof options?.isFullAccess !== "boolean") throw new Error("Choose portal client access explicitly: isFullAccess=true for all pages, false for shared/public pages only.");
    if (!this.gateBridge?.hasGate) throw new Error("Portal invitations require a Gate token. Configure FUSEBASE_GATE_TOKEN.");
    const normalizedEmail = email.trim().toLowerCase();
    // This operation sets an organization role. Do not downgrade a pre-existing
    // owner/manager/member when an account address is supplied for a client invite.
    const directory = gateList(await this.gateBridge.toolCall("listOrgUsers", {
      orgId: this.orgId, includeMetadata: false,
    }, "gate", { applyDefaults: false }), "users", "listOrgUsers");
    const parsed = z.array(z.object({ email: z.string().nullish(), role: z.string().min(1) })).safeParse(directory);
    if (!parsed.success) throw new Error("Cannot verify the organization role. Inspect get_members before inviting.");
    const existing = parsed.data.find(user => user.email?.trim().toLowerCase() === normalizedEmail && user.role !== "client");
    if (existing) {
      throw new Error(`This email already has organization role ${existing.role ?? "unknown"}; use a separate client email to avoid changing its role.`);
    }
    const result = await this.gateBridge.toolCall("inviteToPortal", {
      orgId: this.orgId, portalId,
      body: { email: normalizedEmail, ...(name ? { fullName: name } : {}), orgRole: "client", workspaceRole: "reader", isFullAccess: options.isFullAccess },
    }, "gate", { applyDefaults: false });
    const receipt = z.object({
      userId: z.number().int().positive(), url: z.string().optional(), magicLink: z.string().min(1).nullable(),
    }).safeParse(gatePayload(result));
    if (!receipt.success) throw new Error("Invitation was not confirmed. Check list_portal_clients before retrying.");
    return receipt.data;
  }

  /** Generate a login link for an existing portal member; does not prove email delivery. */
  async getPortalMagicLink(portalId: string, email: string): Promise<unknown> {
    if (!this.gateBridge?.hasGate) throw new Error("Portal magic links require a Gate token to verify existing portal membership.");
    const portal = await this.getPortal(portalId);
    const workspaceId = portal.workspaceId;
    if (typeof workspaceId !== "string" || !workspaceId || typeof portal.domain !== "string" || !portal.domain) {
      throw new Error("Portal has no usable workspace ID or domain");
    }
    if (portal.orgId != null && portal.orgId !== this.orgId) throw new Error("Portal belongs to a different organization.");
    try { assertTenantHost(portal.domain); }
    catch { throw new Error("Portal has no usable domain. Check list_portals before requesting a link."); }
    const members = await new GateDirectory(this.gateBridge, this.orgId).portalMembers(workspaceId);
    const normalizedEmail = email.trim().toLowerCase();
    if (!members.some(member => member.email?.trim().toLowerCase() === normalizedEmail)) {
      throw new Error("Email is not an existing member of this portal; invite it with an explicit access choice first.");
    }
    return this.request<unknown>(apiPath`/v2/api/workspaces/${workspaceId}/magic-links` + `?orgId=${encodeURIComponent(this.orgId)}`, {
      method: "POST",
      body: JSON.stringify({ email: normalizedEmail, url: `https://${portal.domain}`, deleteMagicLinkIds: [] }),
    });
  }

  // ─── Billing & User Preferences ───────────────────────────────

  /**
   * Run several independent reads. A part that fails is null and named in `unavailable` (with
   * why); if every part fails, throw the first error, so a total failure never looks like
   * "nothing set".
   */
  private async readParts<K extends string>(parts: Record<K, Promise<unknown>>): Promise<Record<K, unknown> & { unavailable?: Record<string, string> }> {
    const keys = Object.keys(parts) as K[];
    const settled = await Promise.allSettled(keys.map((k) => parts[k]));
    const failures = settled.flatMap((s, i) => (s.status === "rejected" ? [[keys[i], s.reason] as const] : []));
    if (failures.length === keys.length) throw failures[0][1];
    const out = Object.fromEntries(keys.map((k, i) => [k, settled[i].status === "fulfilled" ? (settled[i] as PromiseFulfilledResult<unknown>).value : null])) as Record<K, unknown> & { unavailable?: Record<string, string> };
    if (failures.length) out.unavailable = Object.fromEntries(failures.map(([k, e]) => [k, publicErrorMessage(e)]));
    return out;
  }

  /** Get billing credits balance, coupon redemptions, and tokens */
  async getBillingInfo(orgId?: string) {
    const org = orgId || this.orgId;
    return this.readParts({
      credit: this.request<unknown>("/v1/billing/credit"),
      activeCoupons: this.request<unknown>(apiPath`/v2/api/orgs/${org}/coupons`),
      couponTokens: this.request<unknown>(apiPath`/v1/organizations/${org}/coupons`),
    });
  }

  /** Get user notification preferences and web editor variables */
  async getUserPreferences() {
    return this.readParts({
      notificationOptions: this.request<unknown>("/v1/notification/options"),
      webEditorVars: this.request<unknown>("/v2/api/web-editor/user/vars"),
      lastOpenedWorkspaces: this.request<unknown>("/v1/users/vars/lastOpenedWorkspaces"),
    });
  }

  /** Toggle web editor sidebar collapse state */
  async setUserSidebarCollapsed(collapsed: boolean): Promise<unknown> {
    return this.request<unknown>("/v2/api/users/vars/sidebarCollapsed", {
      method: "POST",
      body: JSON.stringify({ value: collapsed ? "1" : "0" }),
    });
  }

  /** Get workspace premium subscription tier and expiration */
  async getWorkspacePremiumStatus(workspaceId?: string): Promise<unknown> {
    const ws = workspaceId || "default";
    return this.request<unknown>(apiPath`/v1/workspaces/${ws}/premium`);
  }

  /** Get active data import job status in a workspace */
  async getActiveImportStatus(workspaceId: string): Promise<unknown> {
    return this.request<unknown>(apiPath`/v1/workspaces/${workspaceId}/import/activeImport`);
  }

  /** Active feature trials for the signed-in organization (the endpoint takes no org parameter). */
  async getOrgTrials(): Promise<unknown[]> {
    return this.request<unknown[]>("/v2/api/orgs/trials");
  }

  // ─── Helpers ──────────────────────────────────────────────────

  /** Generate a random ID matching Fusebase's format (16-char alphanumeric) */
  private generateId(): string {
    return randomId(16);
  }
}
