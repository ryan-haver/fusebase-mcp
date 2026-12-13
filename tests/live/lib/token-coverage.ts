import { z } from "zod";
import { toolConnections } from "../../../src/tool-connections.js";

/** The comparison twin must see session changes, but local utilities are outside the measurement. */
export const SESSION_TOOLS = new Set(["set_tool_tier", "switch_active_profile"]);
export function isLocalTool(name: string) {
  if (name === "refresh_auth" || name === "check_session_health") return true;
  if (SESSION_TOOLS.has(name)) return false;
  return toolConnections(name).some(c => c === "local" || c === "cli");
}

const suite = z.string().regex(/^[a-zA-Z0-9_.-]{1,128}$/);
const source = z.object({
  commit: z.string().regex(/^[a-f0-9]{40,64}$/),
  sourceHash: z.string().regex(/^[a-f0-9]{64}$/),
  dirty: z.boolean(),
});
export const comparison = z.object({
  suite, tool: z.string().regex(/^[a-z][a-z0-9_]*$/), ok: z.boolean(), write: z.boolean(),
  writeId: z.number().int().positive().optional(), at: z.string().optional(),
  verified: z.enum(["read-back", "exempt", "cleanup", "unproven"]).optional(),
  bothFailed: z.boolean().optional(), error: z.string().optional(),
}).refine(c => (!c.bothFailed || (!c.ok && !c.write)) && (!c.verified || (c.write && c.ok)));
export type CoverageCall = z.infer<typeof comparison>;
export const suiteResult = z.object({
  suite, completed: z.boolean(), finishedAt: z.iso.datetime().optional(),
  runId: z.string().min(1).optional(), source: source.optional(), sourceChanged: z.boolean().optional(),
});

interface Proof { id: number; tool: string; proof?: string; exempt?: string; cleanup?: boolean }
export function withProof(call: CoverageCall, writes: ReadonlyMap<number, Proof>): CoverageCall {
  if (!call.ok || !call.write) return call;
  const write = call.writeId === undefined ? undefined : writes.get(call.writeId);
  const verified = !write || write.tool !== call.tool ? "unproven"
    : write.proof ? "read-back" : write.exempt ? "exempt" : write.cleanup ? "cleanup" : "unproven";
  return { ...call, verified };
}
