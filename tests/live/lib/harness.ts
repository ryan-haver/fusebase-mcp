/**
 * Shared harness for live (network) test suites.
 *
 * Guarantees that every suite:
 *  - runs only against an explicitly configured sandbox workspace (never "the first workspace")
 *  - treats error-shaped tool results as failures, not passes
 *  - records skips explicitly instead of swallowing failures in catch blocks
 *  - exits non-zero on any failure (see runSuite)
 *  - proves every write with a fresh read (see "Write verification" below)
 */

import type { FlowRun, LiveResult } from "./tool-results.js";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { fileURLToPath } from "url";
import { z } from "zod";
import { version } from "../../../src/version.js";
import { publicErrorMessage } from "../../../src/error-redaction.js";
import { isReadOperation } from "../../../src/tool-effects.js";
import { skipAutomationWrite, automationSkip } from "./automation-policy.js";
import { journalMutation, coverageAttempt } from "./fixture-journal.js";
import { SESSION_TOOLS, isLocalTool, withProof, type CoverageCall } from "./token-coverage.js";
import { sourceIdentity } from "../../../scripts/lib/evidence.js";
import { loadEnvironment } from "../../../src/config.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, "..", "..", "..");

await loadEnvironment();

// ─── Counters ───────────────────────────────────────────────────────

export const stats = {
  total: 0,
  passed: 0,
  skipped: [] as Array<{ what: string; reason: string }>,
  knownGaps: [] as string[],
  knownGapsFixed: [] as string[],
  executedTools: new Set<string>(),
};

export class AssertionError extends Error {}

export function assert(condition: unknown, message: string): asserts condition {
  stats.total++;
  if (!condition) throw new AssertionError(`❌ Assertion failed: ${message}`);
  stats.passed++;
}

/**
 * Record a check that could not run for a legitimate reason (feature not enabled for the
 * org, plan limit, etc). Skips are reported separately and never count as passes.
 */
export function skip(what: string, reason: string): void {
  stats.skipped.push({ what, reason });
  console.log(`⏭️  SKIP ${what}: ${reason}`);
}

/**
 * A check that is expected to fail until a tracked remediation finding is fixed
 * (IDs from docs/PLAN-review-remediation.md). Failing is reported but does not fail the
 * suite; passing is reported loudly so the marker gets removed.
 */
export function knownGap(findingId: string, what: string, condition: boolean): void {
  if (condition) {
    stats.knownGapsFixed.push(`${findingId}: ${what}`);
    console.log(`🎉 ${what} now passes — ${findingId} may be fixed; replace knownGap() with assert()`);
  } else {
    stats.knownGaps.push(`${findingId}: ${what}`);
    console.log(`🚧 KNOWN GAP ${findingId}: ${what}`);
  }
}

export function assertString(val: unknown, field: string, minLength = 1): asserts val is string {
  assert(typeof val === "string" && val.trim().length >= minLength, `Expected '${field}' to be a non-empty string, got: ${JSON.stringify(val)}`);
}

export function assertNumber(val: unknown, field: string): asserts val is number {
  assert(typeof val === "number" && !Number.isNaN(val), `Expected '${field}' to be a number, got: ${JSON.stringify(val)}`);
}

export function assertBoolean(val: unknown, field: string): asserts val is boolean {
  assert(typeof val === "boolean", `Expected '${field}' to be a boolean, got: ${JSON.stringify(val)}`);
}

export function assertArray(val: unknown, field: string, minLength = 0): asserts val is unknown[] {
  assert(Array.isArray(val) && val.length >= minLength, `Expected '${field}' to be an array with >= ${minLength} items, got: ${JSON.stringify(val)?.slice(0, 300)}`);
}

export function assertObject(val: unknown, field: string): asserts val is Record<string, unknown> {
  assert(val !== null && typeof val === "object" && !Array.isArray(val), `Expected '${field}' to be an object, got: ${JSON.stringify(val)?.slice(0, 300)}`);
}

export function assertEqual(actual: unknown, expected: unknown, field: string): void {
  assert(actual === expected, `Field '${field}' mismatch: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

export function assertIncludes(actual: unknown, substring: string, field: string): void {
  assert(typeof actual === "string" && actual.includes(substring), `Field '${field}' expected to include '${substring}', got:\n${String(actual).slice(0, 500)}`);
}

// ─── Sandbox workspace ──────────────────────────────────────────────

/**
 * The workspace every live suite must run in. Set FUSEBASE_WORKSPACE_ID (or pass
 * --workspace=<id>). There is deliberately no fallback: tests create and delete data.
 */
export function requireSandboxWorkspace(): string {
  const fromArg = process.argv.find((a) => a.startsWith("--workspace="))?.split("=")[1];
  const ws = fromArg || process.env.FUSEBASE_WORKSPACE_ID;
  if (!ws) {
    throw new Error(
      "No sandbox workspace configured. Set FUSEBASE_WORKSPACE_ID in .env (or pass --workspace=<id>). " +
      "Live suites create and delete data and will not guess a workspace.",
    );
  }
  return ws;
}

// ─── MCP client ─────────────────────────────────────────────────────

const policy = z.object({
  version: z.string(), tier: z.enum(["core", "focused", "all"]),
  readOnly: z.boolean(), remote: z.boolean(), profileLocked: z.boolean(),
  filtered: z.boolean(), canChangeTier: z.boolean(),
});

interface ConnectionOptions {
  tier?: "core" | "all";
  env?: Record<string, string>;
  fullCatalog?: boolean;
}

/** Check the local server contract before creating any sandbox fixtures. */
export async function checkLiveServer(client: Client, opts: ConnectionOptions = {}) {
  const response = await client.readResource({ uri: "fusebase://status" });
  const item = response.contents[0];
  if (!item || !("text" in item) || typeof item.text !== "string") throw new Error("Missing server status. Rebuild the MCP server before live testing.");
  const status = policy.parse(JSON.parse(item.text));
  if (status.version !== version) throw new Error("Server version differs from this checkout. Rebuild before live testing.");
  if (status.readOnly || status.filtered) throw new Error("This live suite requires an unfiltered writable sandbox. Use stdio with a dedicated test profile.");
  if (opts.fullCatalog && (status.remote || status.profileLocked)) {
    throw new Error("This suite tests local-only features. Run it with a dedicated stdio sandbox. Keep the shared HTTP policy in place.");
  }
  const tier = opts.tier ?? "all";
  if (status.tier !== tier) {
    if (!status.canChangeTier) throw new Error(`The sandbox server cannot select the ${tier} tier. Set FUSEBASE_TOOLS=${tier} on a fixed HTTP server.`);
    await parseToolResult("set_tool_tier", await client.callTool({ name: "set_tool_tier", arguments: { tier } }));
  }
}

/** Start dist/index.js over stdio, or attach to the Streamable HTTP session at FUSEBASE_MCP_URL. */
export async function connectMcp(name: string, opts: ConnectionOptions = {}): Promise<Client> {
  const url = process.env.FUSEBASE_MCP_URL;
  if (url && COVERAGE) throw new Error("Token comparison uses a separate local server. Unset FUSEBASE_MCP_URL.");
  const token = process.env.MCP_AUTH_TOKEN;
  const http = url ? new StreamableHTTPClientTransport(new URL(url),
    token ? { requestInit: { headers: { Authorization: `Bearer ${token}` } } } : undefined) : undefined;
  const transport = http ?? new StdioClientTransport({
    command: process.execPath,
    args: [path.join(ROOT_DIR, "dist", "index.js")],
    env: { ...(process.env as Record<string, string>), FUSEBASE_TOOLS: opts.tier ?? "all", ...opts.env },
    stderr: process.env.LIVE_TEST_VERBOSE ? "inherit" : "ignore",
  });
  const client = new Client({ name, version: "1.0.0" }, { versionNegotiation: { mode: "auto" } });
  if (http) {
    const close = client.close.bind(client);
    client.close = async () => {
      try { if (http.sessionId) await http.terminateSession(); }
      finally { await close(); }
    };
  }
  try {
    await client.connect(transport);
    await checkLiveServer(client, opts);
    if (COVERAGE) await attachTokenTwin(client, name, opts);
    return client;
  } catch (error) {
    await client.close().catch(() => undefined);
    throw error;
  }
}

// ─── Token-only coverage (LIVE_TOKEN_COVERAGE=1) ────────────────────
//
// Measures which tools work with only Gate/Dashboards tokens (no session cookie). Each
// suite client gets a twin server with an empty data folder and no cookie. Failed reads
// can fall back to the normal server. An uncertain mutation is never repeated.
// A twin write counts as working
// only when the suite's verifyWrite() proves it. Results are appended to a JSONL file and
// summarised by scripts/token-coverage-report.ts.

const COVERAGE = process.env.LIVE_TOKEN_COVERAGE === "1";
const COVERAGE_FILE = process.env.LIVE_TOKEN_COVERAGE_FILE || path.join(os.tmpdir(), "fusebase-token-coverage.jsonl");
const coverageSource = COVERAGE ? sourceIdentity(ROOT_DIR) : undefined;
let coverageFlushed = false;
const tokenTwins = new WeakMap<Client, Client>();
const suiteName = path.basename(process.argv[1] ?? "unknown", ".ts");

const coverage: CoverageCall[] = [];

async function attachTokenTwin(client: Client, name: string, opts: ConnectionOptions): Promise<void> {
  const emptyDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fusebase-token-only-"));
  const twin = new Client({ name: name + "-token-only", version: "1.0.0" }, { versionNegotiation: { mode: "auto" } });
  try {
    await twin.connect(new StdioClientTransport({
      command: process.execPath,
      args: [path.join(ROOT_DIR, "dist", "index.js")],
      env: {
        ...(process.env as Record<string, string>),
        FUSEBASE_TOOLS: opts.tier ?? "all",
        ...opts.env,
        FUSEBASE_NO_DOTENV: "1",
        FUSEBASE_OP_ENVIRONMENT_ID: "",
        FUSEBASE_DATA_DIR: emptyDataDir,
        FUSEBASE_COOKIE: "",
      },
      stderr: process.env.LIVE_TEST_VERBOSE ? "inherit" : "ignore",
    }));
    await checkLiveServer(twin, opts);
    const health = await parseToolResult("check_session_health", await twin.callTool({ name: "check_session_health", arguments: {} }));
    const connected = z.object({ authMode: z.literal("DIRECT_TOKEN"), authenticated: z.literal(true), tenantMismatch: z.literal(false) });
    if (!connected.safeParse(health).success) throw new AssertionError("Token-only comparison requires a verified token profile for the sandbox organization.");
  } catch (error) {
    await twin.close().catch(() => undefined);
    fs.rmSync(emptyDataDir, { recursive: true, force: true });
    throw error;
  }
  tokenTwins.set(client, twin);
  const close = client.close.bind(client);
  client.close = async () => {
    await twin.close().catch(() => undefined);
    try { fs.rmSync(emptyDataDir, { recursive: true, force: true }); }
    finally { await close(); }
  };
  console.log("🪙 token-only coverage: twin server connected (" + name + ")");
}

type ComparisonResult = { ok: true; data: unknown; call: CoverageCall } | { ok: false; call: CoverageCall };

/** A read may fall back. Keep the exact comparison record across concurrent completions. */
async function callOnTwin(twin: Client, name: string, args: Record<string, unknown>, timeout?: number): Promise<ComparisonResult> {
  const write = !isReadOperation(name, args);
  const call: CoverageCall = { suite: suiteName, tool: name, ok: false, write, at: callSite() };
  coverage.push(call);
  return coverageAttempt<ComparisonResult>(write, async () => {
    try {
      const invoke = async () => parseToolResult(name, await twin.callTool({ name, arguments: args },
        timeout === undefined ? undefined : { timeout }));
      const data = await (write ? journalMutation(name, args, invoke) : invoke());
      call.ok = true;
      return { ok: true, data, call };
    } catch (err) {
      call.error = publicErrorMessage(err).replace(/\s+/g, " ").slice(0, 300);
      throw err;
    }
  }, async () => ({ ok: false, call }));
}

/** A completion line ends each suite, including suites that stopped early. */
function flushCoverage(completed: boolean): void {
  if (!coverageSource || coverageFlushed) return;
  const current = sourceIdentity(ROOT_DIR);
  const sourceChanged = current.commit !== coverageSource.commit || current.sourceHash !== coverageSource.sourceHash;
  const proof = new Map(writes.map(write => [write.id, write]));
  const lines = coverage.map(call => JSON.stringify(withProof(call, proof)));
  lines.push(JSON.stringify({
    suite: suiteName, completed: completed && !sourceChanged, finishedAt: new Date().toISOString(),
    source: coverageSource, sourceChanged, runId: process.env.LIVE_RUN_ID,
  }));
  fs.mkdirSync(path.dirname(COVERAGE_FILE), { recursive: true });
  fs.appendFileSync(COVERAGE_FILE, lines.join("\n") + "\n", { mode: 0o600 });
  coverageFlushed = true;
  console.log("🪙 token-only coverage: " + coverage.length + " calls recorded in " + COVERAGE_FILE);
  if (sourceChanged) throw new AssertionError("Source changed during token-only comparison. Retain the log and rerun against unchanged source.");
}

export class ToolError extends Error {
  constructor(public tool: string, public detail: string) {
    super(`Tool '${tool}' failed: ${detail}`);
  }
}

const failedReads = new WeakMap<Error, {name:string; args:Record<string, unknown>}>();
/** Explicit negative read: only a real read call with an upstream 404/410 proves absence. */
export function confirmNotFound(error: unknown): boolean {
  if (!(error instanceof ToolError)) return false;
  const read = failedReads.get(error);
  if (!read || !/(?:API error:|HTTP(?: status)?)\s*(?:404|410)\b/i.test(error.detail)) return false;
  noteRead(read.name, read.args);
  return true;
}

/** Returns true when a parsed tool payload is an error envelope rather than data. */
export function isErrorPayload(data: unknown): boolean {
  if (data === null || typeof data !== "object" || Array.isArray(data)) return false;
  const obj = data as Record<string, unknown>;
  if (obj.success === false) return true;
  if ("error" in obj && obj.error) {
    // Error-only envelopes: { error }, { error, success }, { error, code }, ...
    const dataKeys = Object.keys(obj).filter((k) => !["error", "success", "code", "message", "status"].includes(k));
    return dataKeys.length === 0;
  }
  return false;
}

/**
 * Call a tool and return its parsed payload. Throws ToolError when the result is
 * flagged isError, when the text starts with "Error", or when the JSON payload is an
 * error envelope ({ error: ... } / { success: false }).
 */
export function callTool(client: Client, name: "list_flow_runs", args: { runId: string }, options?: { timeoutMs?: number }): Promise<FlowRun>;
export function callTool<K extends string>(client: Client, name: K, args?: Record<string, unknown>, options?: { timeoutMs?: number }): Promise<LiveResult<K>>;
export async function callTool(client: Client, name: string, args: Record<string, unknown> = {}, options: { timeoutMs?: number } = {}): Promise<unknown> {
  if (skipAutomationWrite(name)) throw new Error(automationSkip);
  stats.executedTools.add(name);
  const twin = tokenTwins.get(client);
  let twinFailure: CoverageCall | undefined;
  if (twin && SESSION_TOOLS.has(name)) {
    await parseToolResult(name, await twin.callTool({ name, arguments: args }));
  } else if (twin && !isLocalTool(name)) {
    const proofRead = readCallsInVerification !== undefined && isReadOperation(name, args);
    const viaTwin = await callOnTwin(twin, name, args, options.timeoutMs);
    // A read that proves a write takes its answer from the normal server (the ground truth);
    // the twin's answer is only recorded, so a token-mode read gap can't fake or block a proof.
    if (viaTwin.ok && !proofRead) {
      noteRead(name, args);
      viaTwin.call.writeId = noteWrite(name, args);
      return viaTwin.data;
    }
    if (!viaTwin.ok) twinFailure = viaTwin.call;
  }
  let data: unknown;
  try {
    const invoke = async () => parseToolResult(name, await client.callTool({ name, arguments: args },
      options.timeoutMs === undefined ? undefined : { timeout: options.timeoutMs }));
    data = await (isReadOperation(name, args) || isLocalTool(name) || SESSION_TOOLS.has(name) ? invoke() : journalMutation(name, args, invoke));
  } catch (err) {
    if (err instanceof Error && isReadOperation(name, args)) failedReads.set(err, {name,args});
    // Failing in both modes (e.g. reading a page that was just deleted) says nothing about tokens.
    if (twinFailure) twinFailure.bothFailed = true;
    throw err;
  }
  noteRead(name, args);
  // Only a successful response claims a write happened, so only then does it need proof.
  noteWrite(name, args);
  return data;
}

async function parseToolResult(name: string, res: Awaited<ReturnType<Client["callTool"]>>): Promise<unknown> {
  const first: unknown = Array.isArray(res.content) ? res.content[0] : undefined;
  const text = first && typeof first === "object" && "text" in first ? first.text : undefined;
  if (res.isError) throw new ToolError(name, String(text ?? "unknown error"));
  if (typeof text !== "string") return first;
  if (/^\s*Error\b/.test(text)) throw new ToolError(name, text);
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return text;
  }
  if (isErrorPayload(data)) throw new ToolError(name, JSON.stringify(data).slice(0, 500));
  return data;
}

// ─── Shared reads ───────────────────────────────────────────────────

export interface ViewRepresentation {
  global_id: string; // e.g. "table", "kanban"
  is_default?: boolean;
  settings?: { groupByField?: string; [key: string]: unknown };
}

/** A view's representations (kanban/table, grouping), read from the Dashboards service. */
export async function readViewRepresentations(client: Client, dashboardId: string, viewId: string): Promise<ViewRepresentation[]> {
  const res = await callTool(client, "fusebase_direct_tool_call", {
    opId: "getDashboardView",
    target: "dashboards",
    args: { dashboardId, viewId },
  });
  assertObject(res, "getDashboardView result");
  const data = res.data ?? res;
  assertObject(data, "getDashboardView data");
  const view = data.data ?? data;
  assertObject(view, "getDashboardView view");
  assertArray(view?.representations, `getDashboardView(${viewId}).representations`);
  return view.representations as ViewRepresentation[];
}

/**
 * Find a user variable by name anywhere in a preferences payload: either a `{ [name]: value }`
 * property or a `{ name|key: name, value }` entry. Returns undefined when it isn't present.
 */
export function findUserVar(payload: unknown, name: string): { value: unknown } | undefined {
  if (payload === null || typeof payload !== "object") return undefined;
  if (Array.isArray(payload)) {
    for (const item of payload) {
      const hit = findUserVar(item, name);
      if (hit) return hit;
    }
    return undefined;
  }
  const obj = payload as Record<string, unknown>;
  if (name in obj) return { value: obj[name] };
  if ((obj.name === name || obj.key === name) && "value" in obj) return { value: obj.value };
  for (const v of Object.values(obj)) {
    const hit = findUserVar(v, name);
    if (hit) return hit;
  }
  return undefined;
}

// ─── Write verification ─────────────────────────────────────────────
//
// A write's own response ("created", "updated") is not proof that FuseBase stored the data.
// Every successful call classified as a remote mutation is recorded (an error response claims no write),
// and must then be proven by verifyWrite(): a
// check that makes at least one fresh read call and passes (retried while FuseBase catches up).
// Writes that can't be read back are exempted with noReadBack(reason); deletes made during
// cleanup are proven by the leftover sweep. At the end of a suite, unproven writes are listed
// and, unless LIVE_VERIFY_WRITES=report, fail the suite.

export interface WriteRecord {
  id: number;
  tool: string;
  args: string;
  at: string; // suite file:line that made the call
  proof?: string; // how it was proven (read tools used)
  exempt?: string; // why it can't be read back
  cleanup?: boolean; // made during cleanup: proven by the leftover sweep
}

export const writes: WriteRecord[] = [];
let inCleanup = false;
const cleanupFailures: unknown[] = [];
let readCallsInVerification: string[] | undefined;

function callSite(): string {
  const frames = new Error().stack?.split("\n") ?? [];
  for (const f of frames) {
    const m = f.match(/tests[\\/]live[\\/]([^\\/:]+\.ts):(\d+)/);
    if (m) return m[1] + ":" + m[2];
  }
  return "unknown";
}

function summarizeArgs(args: Record<string, unknown>): string {
  const keep = ["workspaceId", "pageId", "noteId", "databaseId", "dashboardId", "viewId", "title", "name", "tier", "flowId", "folderId"];
  return keep.filter((k) => args[k] !== undefined).map((k) => k + "=" + String(args[k]).slice(0, 40)).join(" ");
}

/** A successful read inside a verifyWrite check counts as a fresh read. */
function noteRead(name: string, args: Record<string, unknown>): void {
  if (isReadOperation(name, args) && readCallsInVerification) readCallsInVerification.push(name);
}

function noteWrite(name: string, args: Record<string, unknown>): number | undefined {
  if (!isReadOperation(name, args) && !SESSION_TOOLS.has(name) && (!isLocalTool(name) || /^fusebase_cli_(init|deploy|app_update|secret_create|sidecar_add|sidecar_remove)$/.test(name))) {
    const id = writes.length + 1;
    writes.push({ id, tool: name, args: summarizeArgs(args), at: callSite(), cleanup: inCleanup || undefined });
    return id;
  }
}

/** The most recent writes of `tool` not yet proven or exempted (newest first). */
function pendingWrites(tool: string, count: number): WriteRecord[] {
  const pending = writes.filter((w) => w.tool === tool && !w.proof && !w.exempt && !w.cleanup).reverse().slice(0, count);
  if (pending.length < count) throw new AssertionError("❌ verifyWrite: expected " + count + " unproven '" + tool + "' write(s), found " + pending.length);
  return pending;
}

/**
 * Prove the latest `count` writes of `tool` with a fresh read. `check` must call at least one
 * read tool through callTool and throw (e.g. via assert) if the data isn't as expected. It is
 * retried until it passes or `timeoutMs` elapses, since FuseBase can take a moment to reflect a write.
 */
export async function verifyWrite(
  tool: string,
  what: string,
  check: () => Promise<unknown>,
  opts: { count?: number; timeoutMs?: number; intervalMs?: number } = {},
): Promise<void> {
  const targets = pendingWrites(tool, opts.count ?? 1);
  const deadline = Date.now() + (opts.timeoutMs ?? 15_000);
  let lastError: unknown;
  for (;;) {
    readCallsInVerification = [];
    const totalBefore = stats.total;
    const passedBefore = stats.passed;
    try {
      await check();
      const reads = readCallsInVerification;
      if (reads.length === 0) throw new AssertionError("❌ verifyWrite(" + tool + "): the check made no read call; a write's own response is not proof");
      for (const w of targets) w.proof = what + " (read: " + [...new Set(reads)].join(", ") + ")";
      console.log("🔎 verified " + tool + ": " + what);
      return;
    } catch (err) {
      lastError = err;
      // Failed attempts don't count towards the assertion totals.
      stats.total = totalBefore;
      stats.passed = passedBefore;
      if (Date.now() >= deadline || (err instanceof AssertionError && /made no read call/.test(err.message))) break;
      await new Promise((r) => setTimeout(r, opts.intervalMs ?? 1500));
    } finally {
      readCallsInVerification = undefined;
    }
  }
  stats.total++;
  throw lastError instanceof Error ? lastError : new AssertionError("❌ verifyWrite(" + tool + ") failed: " + String(lastError));
}

/** Exempt the latest `count` writes of `tool` that genuinely can't be read back. */
export function noReadBack(tool: string, reason: string, count = 1): void {
  for (const w of pendingWrites(tool, count)) w.exempt = reason;
}

/** Run cleanup deletes: they are proven by the leftover sweep rather than one by one. */
export async function duringCleanup<T>(fn: () => Promise<T>): Promise<T> {
  const was = inCleanup;
  inCleanup = true;
  try {
    return await fn();
  } catch (error) { cleanupFailures.push(error); throw error; } finally {
    inCleanup = was;
  }
}

/** Print how each write was proven; return the unproven ones. */
function writeReport(): WriteRecord[] {
  const unproven = writes.filter((w) => !w.proof && !w.exempt && !w.cleanup);
  const proven = writes.filter((w) => w.proof).length;
  const exempt = writes.filter((w) => w.exempt);
  const cleanup = writes.filter((w) => w.cleanup).length;
  console.log("\n🧾 Writes: " + writes.length + " total — " + proven + " proven by a fresh read, " + exempt.length + " exempt, " + cleanup + " cleanup (pending independent sweep), " + unproven.length + " UNPROVEN");
  for (const w of exempt) console.log("   ⚪ " + w.tool + " at " + w.at + ": no read-back — " + w.exempt);
  for (const w of unproven) console.log("   🔴 " + w.tool + " at " + w.at + " " + w.args);
  return unproven;
}

// ─── Runner ─────────────────────────────────────────────────────────

/**
 * Run a suite's main function with honest reporting: prints totals and skips, and exits
 * 1 on any thrown error. Success banners are printed only when the suite completed.
 */
export function runSuite(title: string, main: () => Promise<void>): void {
  const started = Date.now();
  main()
    .then(() => {
      if (cleanupFailures.length) throw new AggregateError(cleanupFailures, "Cleanup failed; fixture journal retained");
      const unproven = writeReport();
      flushCoverage(unproven.length === 0);
      if (unproven.length > 0 && process.env.LIVE_VERIFY_WRITES !== "report") {
        throw new AssertionError("❌ " + unproven.length + " write(s) were not proven by a fresh read (listed above). Add verifyWrite() after each, or noReadBack() with a reason.");
      }
      const secs = ((Date.now() - started) / 1000).toFixed(1);
      console.log(`\n✅ ${title}: ${stats.passed}/${stats.total} assertions passed, ${stats.skipped.length} skipped, ${stats.knownGaps.length} known gaps, ${stats.executedTools.size} tools exercised (${secs}s)`);
      for (const s of stats.skipped) console.log(`   ⏭️  ${s.what}: ${s.reason}`);
      for (const g of stats.knownGaps) console.log(`   🚧 ${g}`);
      for (const g of stats.knownGapsFixed) console.log(`   🎉 now passing, remove marker: ${g}`);
      // Only identifiers go into the public snapshot. Skip reasons and tool arguments stay local.
      const names = (items: string[]) => [...new Set(items.filter(name => /^[a-z][a-z0-9_]*$/.test(name)))].sort().join(",");
      console.log("MCP_CALLED=" + names([...stats.executedTools]));
      console.log("MCP_SKIPPED=" + names(stats.skipped.map(item => item.what)));
      process.exit(0);
    })
    .catch((err) => {
      try {
        flushCoverage(false);
      } catch (e) {
        console.error("⚠️  could not write token coverage:", e);
      }
      console.error(`\n❌ ${title} FAILED after ${stats.passed}/${stats.total} assertions:\n`, publicErrorMessage(err));
      if (err instanceof Error && process.env.LIVE_TEST_VERBOSE) console.error(publicErrorMessage(err.stack));
      process.exit(1);
    });
}
