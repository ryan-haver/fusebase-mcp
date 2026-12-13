import { readFileSync } from "node:fs";
import { z } from "zod";
import { evidenceState, type EvidenceRun, type SourceIdentity } from "./evidence.js";
import { OFFLINE, LIVE, FOCUSED } from "./test-stages.js";

// Only publish the defined fields of known stages. Never serialize command output,
// skip reasons, fixture journals, arbitrary stage names, environment or machine paths.
const stages = [...OFFLINE, ...LIVE, ...FOCUSED];
const stageName = z.string().refine(name => stages.some(s => s.name === name));
const sha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const source = z.object({ commit: sha, sourceHash: z.string().regex(/^[a-f0-9]{64}$/), dirty: z.boolean() });
const count = z.int().nonnegative();
const names = z.array(z.string()).max(1000).optional();
const recorded = z.object({
  kind: z.enum(["offline", "live"]), order: count, passed: z.boolean(), secs: z.number().nonnegative(),
  runAt: z.iso.datetime(), commit: sha, assertions: z.object({ passed: count, total: count })
    .refine(a => a.passed <= a.total).optional(),
  tools: count.optional(), skipped: count.optional(), knownGaps: count.optional(),
  calledTools: names, skippedTools: names,
});

export const runSchema = z.object({
  schemaVersion: z.literal(2), runId: z.uuid(), source, selectedStages: z.array(stageName).max(stages.length),
  startedAt: z.iso.datetime(), finishedAt: z.iso.datetime().optional(), complete: z.boolean(),
  sourceChanged: z.boolean().optional(), runtime: z.string().regex(/^v\d+\.\d+\.\d+$/), stages: z.record(stageName, recorded),
}).refine(run => Object.entries(run.stages).every(([name, stage]) =>
  stage.kind === (OFFLINE.some(s => s.name === name) ? "offline" : "live")
));

export function recordedRun(file: string): EvidenceRun | undefined {
  try {
    const parsed = runSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
    if (parsed.success) return parsed.data;
  } catch { /* An empty checkout has no results. */ }
  console.warn("No usable validation record. Run npm run test:offline to generate one.");
}

export function dashboardEvidence(current: SourceIdentity, registered: Set<string>, run?: EvidenceRun) {
  const state = evidenceState(run, current);
  const status = state === "current" && !run?.finishedAt ? "incomplete" : state;
  const selected = [...new Set(run?.selectedStages)];
  const known = (names?: string[]) => [...new Set(names?.filter(name => registered.has(name)))].sort();
  const checks = selected.map(name => {
    const stage = run?.stages[name];
    const passed = stage?.passed && stage.assertions?.passed === stage.assertions?.total;
    return {
      name, kind: OFFLINE.some(s => s.name === name) ? "offline" : "live",
      status: !stage ? "not-run" : passed ? "passed" : "failed",
      duration: stage?.secs ?? null, finishedAt: stage?.runAt ?? null,
      passed: stage?.assertions?.passed ?? null, total: stage?.assertions?.total ?? null,
      skipped: stage?.skipped ?? null, gaps: stage?.knownGaps ?? null,
      tools: stage?.tools ?? null, called: known(stage?.calledTools), excluded: known(stage?.skippedTools),
    };
  });
  return {
    status, source: current, runId: run?.runId ?? null, recordedSource: run?.source ?? null,
    startedAt: run?.startedAt ?? null, finishedAt: run?.finishedAt ?? null,
    runtime: run?.runtime ?? null, checks,
    standard: [...OFFLINE, ...LIVE].map(stage => stage.name),
  };
}
