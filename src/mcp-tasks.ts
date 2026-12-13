import { randomBytes } from "node:crypto";
import {
  TASKS_EXTENSION_ID_V2 as id, GetTaskRequestV2Schema, CancelTaskRequestV2Schema, InputResponsesV2Schema,
  hasTaskClientCapabilityV2, type TaskV2,
} from "@modelcontextprotocol/ext-tasks/core/v2";
import {
  MissingRequiredClientCapabilityError, ProtocolError, ProtocolErrorCode, PROTOCOL_VERSION_META_KEY,
  type McpServer, type Result, type ServerContext, type ServerExtension,
} from "@modelcontextprotocol/server";
import { object } from "./upstream-reply.js";
import { principal } from "./oauth.js";
import { starterTools } from "./starter.js";
import { canChangeTier, type ToolPolicy } from "./tool-catalog.js";
import { mcp } from "./mcp-version.js";

// SEP-2663 is server-directed. Never promote a mutation, an interactive request, or an arbitrary upstream call.
const coreReads = new Set(["get_page_content", "search_pages"]);
const eligible = new Set([
  ...coreReads, "get_database_rows", "export_csv", "list_all_databases",
  "list_dashboards", "list_database_row_ids", "get_database_schema", "fusebase_discover_operations",
]);
export function supportsBackgroundRead(name: string): boolean {
  return eligible.has(name);
}

// Extensions are installed in the SDK constructor, before the tool registry is available.
// All eligible tools are read-only and support both local and remote execution.
export function effectiveTaskDelay(policy: ToolPolicy & { allTools?: boolean; taskAfterMs?: number }) {
  const delay = policy.taskAfterMs ?? (policy.stateless ? 0 : 2000);
  if (!delay) return 0;
  const extended = policy.allTools || policy.starter || policy.allowTools || canChangeTier(policy);
  for (const name of extended ? eligible : coreReads) {
    if ((!policy.starter || starterTools.has(name)) && (!policy.allowTools || policy.allowTools.includes(name)) &&
      !policy.denyTools?.includes(name)) return delay;
  }
  return 0;
}

const ttlMs = 300_000;
const maxTasks = 64;
const maxStoredBytes = 16 * 1024 * 1024;
const maxResultBytes = 4 * 1024 * 1024;

export function taskDelay(value: string | undefined, stateless: boolean): number {
  if (value === undefined) return stateless ? 0 : 2000;
  if (!/^(0|[1-9]\d*)$/.test(value) || Number(value) > 60_000) {
    throw new Error("FUSEBASE_TASK_AFTER_MS must be an integer from 0 (off) to 60000.");
  }
  return Number(value);
}

type Entry = {
  info: TaskV2;
  name: string;
  owner: string;
  controller: AbortController;
  expire: NodeJS.Timeout;
  result?: string;
  error?: { code: number; message: string };
  bytes: number;
  listeners: Set<() => void>;
};

function detailed(entry: Entry) {
  return {
    ...entry.info, ...(entry.result && { result: JSON.parse(entry.result) }), ...(entry.error && { error: entry.error }),
  };
}

function publish(entry: Entry) {
  for (const listener of entry.listeners) {
    try { listener(); } catch { /* A dropped stream must not change the task outcome. */ }
  }
  entry.listeners.clear();
}

export function supportsTasks(ctx: ServerContext) {
  const envelope = ctx.mcpReq.envelope;
  return envelope && PROTOCOL_VERSION_META_KEY in envelope && envelope[PROTOCOL_VERSION_META_KEY] === mcp.modernProtocol &&
    hasTaskClientCapabilityV2({ _meta: envelope });
}

/** Each stdio connection or HTTP handler owns one short-lived, bounded result store. */
export class ReadTasks {
  private readonly entries = new Map<string, Entry>();
  private bytes = 0;
  private closed = false;

  private forget(key: string) {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    this.bytes -= entry.bytes;
    clearTimeout(entry.expire);
    if (entry.info.status === "working") entry.controller.abort();
    publish(entry);
  }

  close() {
    this.closed = true;
    for (const key of this.entries.keys()) this.forget(key);
  }

  find(key: string, owner: string, enabled: (name: string) => boolean) {
    const entry = this.entries.get(key);
    return entry && entry.owner === owner && enabled(entry.name) ? entry : undefined;
  }

  get(key: string, owner: string, enabled: (name: string) => boolean) {
    const entry = this.find(key, owner, enabled);
    if (!entry) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Unknown or expired task.");
    }
    return entry;
  }

  cancel(entry: Entry) {
    if (entry.info.status !== "working") return;
    entry.info = { ...entry.info, status: "cancelled", lastUpdatedAt: new Date().toISOString() };
    entry.controller.abort();
    publish(entry);
  }

  private finish(entry: Entry, result: Result) {
    if (entry.info.status !== "working" || !this.entries.has(entry.info.taskId)) return;
    // Store JSON, not a live result object or a reference to the originating HTTP connection.
    let json = JSON.stringify({ ...result, resultType: "complete" });
    const bytes = Buffer.byteLength(json);
    // Reserve room for a short error for every other task, even if this response fills the pool.
    if (bytes > maxResultBytes || this.bytes + bytes > maxStoredBytes - maxTasks * 256) {
      json = JSON.stringify({
        resultType: "complete", isError: true,
        content: [{ type: "text", text: "Background result too large. Narrow the search, read fewer rows, or use maxLength and offset." }],
      });
    }
    entry.result = json;
    entry.bytes = Buffer.byteLength(json);
    this.bytes += entry.bytes;
    entry.info = { ...entry.info, status: "completed", lastUpdatedAt: new Date().toISOString() };
    publish(entry);
  }

  async run(
    name: string, owner: string, delay: number, signal: AbortSignal, execute: (signal: AbortSignal, attached: () => boolean) => Promise<Result>,
  ): Promise<Result> {
    if (signal.aborted || this.closed || this.entries.size >= maxTasks) return execute(signal, () => true);
    const controller = new AbortController();
    const stop = () => controller.abort();
    signal.addEventListener("abort", stop, { once: true });
    let timer: NodeJS.Timeout | undefined;
    try {
      let attached = true;
      const work = execute(controller.signal, () => attached);
      const fast = await Promise.race([
        work, new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), delay); }),
      ]);
      if (fast !== undefined) return fast;
      if (signal.aborted || this.closed || this.entries.size >= maxTasks) return await work;
      const taskId = randomBytes(32).toString("hex");
      const createdAt = new Date().toISOString();
      const entry: Entry = {
        info: { taskId, createdAt, lastUpdatedAt: createdAt, status: "working", ttlMs, pollIntervalMs: 1000 },
        name, owner, controller, bytes: 0, listeners: new Set(),
        expire: setTimeout(() => this.forget(taskId), ttlMs).unref(),
      };
      this.entries.set(taskId, entry);
      attached = false;
      void work.then(result => this.finish(entry, result)).catch(error => {
        if (entry.info.status !== "working") return;
        entry.info = { ...entry.info, status: "failed", lastUpdatedAt: new Date().toISOString() };
        entry.error = { code: error instanceof ProtocolError ? error.code : -32603, message: "The read could not be completed." };
        publish(entry);
      });
      return { ...entry.info, resultType: "task" };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
    }
  }
}

type TaskScope = { pool: ReadTasks; profile: () => string | undefined; enabled: (name: string) => boolean };
const scopes = new WeakMap<McpServer, TaskScope>();

export function attachTasks(server: McpServer, scope: TaskScope) {
  scopes.set(server, scope);
}
export function useHttpTasks(server: McpServer, pool: ReadTasks) {
  const scope = scopes.get(server);
  if (scope) scope.pool = pool;
}
export function closeTasks(server: McpServer) {
  scopes.get(server)?.pool.close();
}

// Only deliver status for IDs the same client could poll. Check the current policy again
// at delivery because a stdio connection can change its default profile or tier mid-read.
export function watchTasks(server: McpServer | undefined, requested: string[], caller?: string) {
  const scope = server && scopes.get(server);
  const lookup = (key: string) => scope?.pool.find(key, JSON.stringify([scope.profile(), caller]), scope.enabled);
  const ids = [...new Set(requested)].filter(key => {
    const entry = lookup(key);
    return entry && entry.listeners.size < 16;
  });
  return {
    ids,
    start(notify: (status: ReturnType<typeof detailed>) => void, done: () => void) {
      const waiting = new Map<string, () => void>();
      for (const key of ids) {
        const entry = lookup(key);
        if (!entry) continue;
        const send = () => {
          waiting.delete(key);
          const current = lookup(key);
          if (current) notify(detailed(current));
          if (!waiting.size) done();
        };
        if (entry.info.status === "working") {
          if (entry.listeners.size >= 16) continue;
          entry.listeners.add(send);
          waiting.set(key, () => entry.listeners.delete(send));
        } else notify(detailed(entry)); // May finish during the subscription handshake.
      }
      if (!waiting.size) done();
      return () => {
        for (const remove of waiting.values()) remove();
        waiting.clear();
      };
    },
  };
}

export function taskExtension(scope: TaskScope, delay: number): ServerExtension {
  const owner = (ctx: ServerContext) => JSON.stringify([scope.profile(), principal(ctx.http?.authInfo)]);
  function find(key: string, ctx: ServerContext) {
    if (!supportsTasks(ctx)) throw new MissingRequiredClientCapabilityError({ requiredCapabilities: { extensions: { [id]: {} } } });
    return scope.pool.get(key, owner(ctx), scope.enabled);
  }
  return {
    id,
    setup(extension) {
      extension.capability({});
      extension.use("tools/call", (request, ctx, next) => {
        const name = request.params?.name;
        const args = request.params?.arguments;
        if (typeof name !== "string" || !supportsBackgroundRead(name) || !supportsTasks(ctx) || !scope.enabled(name) ||
            ctx.mcpReq.requestState() !== undefined || ctx.mcpReq.inputResponses || ctx.mcpReq.droppedInputResponseKeys ||
            (name === "search_pages" && (!object(args) || !args.query)) ||
            (object(args) && args.profile && args.profile !== (scope.profile() ?? "default"))) {
          return next(request, ctx);
        }
        // A task no longer owns the POST's progress stream or lifetime after the handle is delivered.
        return scope.pool.run(name, owner(ctx), delay, ctx.mcpReq.signal, (signal, attached) =>
          next(request, { ...ctx, mcpReq: {
            ...ctx.mcpReq, signal, notify: message => attached() ? ctx.mcpReq.notify(message) : Promise.resolve(),
          } }));
      });
      const params = GetTaskRequestV2Schema.shape.params;
      extension.setRequestHandler("tasks/get", { params }, ({ taskId }, ctx) => {
        return detailed(find(taskId, ctx));
      });
      extension.setRequestHandler("tasks/cancel", { params: CancelTaskRequestV2Schema.shape.params }, ({ taskId }, ctx) => {
        scope.pool.cancel(find(taskId, ctx));
        return {};
      });
      extension.setRequestHandler("tasks/update", { params }, ({ taskId }, ctx) => {
        find(taskId, ctx);
        // v2 lifts inputResponses onto the request context. All current reads finish elicitation before promotion.
        // Acknowledge and ignore already-satisfied or unknown input keys, as required by the extension.
        if (!InputResponsesV2Schema.safeParse(ctx.mcpReq.inputResponses).success || ctx.mcpReq.droppedInputResponseKeys?.length) {
          throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Expected task inputResponses.");
        }
        return {};
      });
    },
  };
}
