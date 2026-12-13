import { randomUUID } from "node:crypto";
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { checkCancelled, withRequest, type RequestExtra } from "./request-context.js";
import { publicErrorMessage } from "./error-redaction.js";

type ActivityEvent = "tool_call" | "resource_read" | "prompt_get" | "event_poll";
type ActivityOutcome = "success" | "error" | "busy" | "cancelled";
export type InputOutcome = "requested" | "accepted" | "declined" | "blocked" | "invalid" | "skipped";

interface EventFields {
  time: string;
  callId: string;
  tool: string;
  durationMs: number;
}
export type ToolEvent = EventFields & (
  { event: ActivityEvent; outcome: ActivityOutcome } |
  { event: "tool_input"; outcome: InputOutcome }
);

interface Activity {
  active: number;
  lastFinished: number;
  idle: Set<() => void>;
}
const activities = new WeakMap<McpServer, Activity>();
const runtimes = new WeakMap<McpServer, ToolRuntime>();

export function toolActivity(server: McpServer) {
  const activity = activities.get(server);
  return { active: activity?.active ?? 0, lastFinished: activity?.lastFinished ?? 0 };
}

export function whenToolsIdle(server: McpServer): Promise<void> {
  const activity = activities.get(server);
  if (!activity?.active) return Promise.resolve();
  return new Promise(resolve => activity.idle.add(resolve));
}

function counters() {
  return { active: 0, success: 0, error: 0, busy: 0, cancelled: 0 };
}

/** Share one limit across HTTP sessions, tools, prompts, resources and event polls. */
export class ToolRuntime {
  private readonly inputs: Record<InputOutcome, number> = {
    requested: 0, accepted: 0, declined: 0, blocked: 0, invalid: 0, skipped: 0,
  };
  private readonly counts = { tool_call: counters(), resource_read: counters(), prompt_get: counters(), event_poll: counters() };

  constructor(
    private readonly maxConcurrent?: number,
    private readonly audit?: (event: ToolEvent) => void,
  ) {
    if (maxConcurrent !== undefined && (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1)) {
      throw new Error("FUSEBASE_MAX_CONCURRENT_TOOLS must be a positive integer.");
    }
  }

  attach(server: McpServer) {
    runtimes.set(server, this);
    activities.set(server, { active: 0, lastFinished: 0, idle: new Set() });
  }

  inputSnapshot() {
    return { ...this.inputs };
  }

  logInput(tool: string, outcome: InputOutcome) {
    this.inputs[outcome]++;
    if (this.audit) this.record({
      time: new Date().toISOString(), callId: randomUUID(), event: "tool_input", tool, durationMs: 0, outcome,
    });
  }

  private record(event: ToolEvent) {
    try {
      this.audit?.(event);
    } catch {
      // A failing log sink must never turn a completed write into an apparent failure.
      console.error("[fusebase] Failed to write a tool audit event.");
    }
  }

  snapshot(event: ActivityEvent = "tool_call") {
    return { ...this.counts[event], limit: this.maxConcurrent ?? null };
  }

  atCapacity() {
    return this.maxConcurrent !== undefined &&
      Object.values(this.counts).reduce((sum, counters) => sum + counters.active, 0) >= this.maxConcurrent;
  }

  invoke(
    server: McpServer, name: string, handler: () => CallToolResult | Promise<CallToolResult>, extra?: RequestExtra,
  ): Promise<CallToolResult> {
    return this.run(server, "tool_call", name, handler, extra, result => Boolean(result.isError)).catch(error => ({
      isError: true,
      content: [{ type: "text", text: `Error: ${publicErrorMessage(error)}` }],
      // SDK clients validate any structuredContent against the specific tool, even when isError is true.
      ...(error instanceof CapacityError ? { _meta: { code: "SERVER_BUSY", started: false, retryable: true } } : {}),
    }));
  }

  /** The label is a fixed registered name. Never pass a resource URI or prompt arguments. */
  read<T>(
    server: McpServer, event: "resource_read" | "prompt_get" | "event_poll", name: string, extra: RequestExtra, handler: () => Promise<T>,
  ) {
    return this.run(server, event, name, handler, extra, () => false);
  }

  private async run<T>(
    server: McpServer, event: ActivityEvent, name: string, handler: () => T | Promise<T>,
    extra: RequestExtra | undefined, failed: (result: T) => boolean,
  ): Promise<T> {
    const counts = this.counts[event];
    const activity = activities.get(server);
    const start = performance.now();
    const record = (outcome: ActivityOutcome) => {
      counts[outcome]++;
      if (this.audit) this.record({
        time: new Date().toISOString(), event, callId: randomUUID(), tool: name,
        durationMs: Math.round(performance.now() - start), outcome,
      });
    };
    if (this.atCapacity()) {
      record("busy");
      throw new CapacityError("SERVER_BUSY. Server busy. This operation did not start. Retry after another call finishes.");
    }

    counts.active++;
    if (activity) activity.active++;
    try {
      const response = await withRequest(extra, async () => {
        checkCancelled();
        return handler();
      });
      record(extra?.mcpReq.signal.aborted ? "cancelled" : failed(response) ? "error" : "success");
      return response;
    } catch (error) {
      record(extra?.mcpReq.signal.aborted ? "cancelled" : "error");
      throw new Error(publicErrorMessage(error), { cause: error });
    } finally {
      counts.active--;
      if (activity) {
        activity.lastFinished = Date.now();
        if (--activity.active === 0) {
          for (const resolve of activity.idle) resolve();
          activity.idle.clear();
        }
      }
    }
  }
}

export class CapacityError extends Error {}

export function toolRuntime(server: McpServer): ToolRuntime {
  const runtime = runtimes.get(server);
  if (runtime) return runtime;
  const local = new ToolRuntime();
  local.attach(server);
  return local;
}
