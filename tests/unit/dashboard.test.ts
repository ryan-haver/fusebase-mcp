import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { dashboardDiscovery } from "../../scripts/lib/dashboard-discovery.js";
import { dashboardEvidence, runSchema } from "../../scripts/lib/dashboard-evidence.js";
import { requireReleaseEvidence, type EvidenceRun } from "../../scripts/lib/evidence.js";
import { summarize } from "../../apps/client-portal-dashboard/apps/status-dashboard/src/lib/evidence.js";
import { mcp } from "../../src/mcp-version.js";

const source = { commit: "a".repeat(40), sourceHash: "f".repeat(64), dirty: false };
const name = "Live data validation";
const when = "2026-12-10T10:01:09.000Z";
const run: EvidenceRun = {
  schemaVersion: 2, runId: randomUUID(), source, selectedStages: [name],
  startedAt: when, finishedAt: when, complete: true, runtime: process.version,
  stages: { [name]: {
    kind: "live", order: 9, passed: true, secs: 8, runAt: when, commit: source.commit,
    assertions: { passed: 3, total: 3 }, skipped: 2, knownGaps: 1,
    calledTools: ["get_page", "get_page"], skippedTools: ["get_page", "refresh_auth"],
  } },
};
const registered = new Set(["get_page", "refresh_auth"]);
const stage = run.stages[name];

describe("dashboard data", () => {
  it("matches SDK discovery and server policies without user configuration or account access", async () => {
    const data = await dashboardDiscovery();
    expect(data.protocol).toEqual(mcp);
    expect(data.tools).toHaveLength(200);
    expect(data.profiles.starter).toHaveLength(20);
    expect(data.profiles.local).toHaveLength(36);
    expect(data.profiles.http).toHaveLength(32);
    expect(data.profiles.httpAll).toHaveLength(175);
    expect(data.profiles.legacy).toHaveLength(33);
    expect(data.profiles.legacyAll).toHaveLength(176);
    expect(data.profiles.httpAll).not.toContain("set_tool_tier");
    expect(data.tools.filter(t => t.background)).toHaveLength(9);
    expect(data.tools.filter(t => t.app)).toHaveLength(7);
    expect(data.resources.filter(r => r.uri.startsWith("skill:"))).toHaveLength(4);
    expect(data.prompts).toHaveLength(17);
    expect(data.templates).toHaveLength(10);
    expect(data.tools.flatMap(t => t.inputs).every(i => i.description)).toBe(true);
    expect(data.tools.filter(t => t.background || data.profiles.readOnly.includes(t.name)).every(t => t.readOnly)).toBe(true);
  });

  it("does not publish arbitrary run fields, stage names, raw error text or unregistered tool names", () => {
    const raw = { ...run, logs: "private", source: { ...source, workspace: "private" }, stages: {
      [name]: { ...stage, reason: "private", skippedTools: ["private", "refresh_auth"] },
    } };
    const data = dashboardEvidence(source, registered, runSchema.parse(raw));
    expect(JSON.stringify(data)).not.toContain("private");
    expect(data.checks[0].excluded).toEqual(["refresh_auth"]);
    for (const invalid of [
      { ...raw, selectedStages: ["private"] }, { ...raw, runId: "private" },
      { ...raw, stages: { private: stage } }, { ...raw, runtime: "private" },
      { ...raw, stages: { [name]: { ...stage, kind: "offline" } } },
      { ...raw, stages: { [name]: { ...stage, assertions: { passed: 99, total: 1 } } } },
    ]) expect(runSchema.safeParse(invalid).success).toBe(false);
  });

  it("deduplicates named calls while preserving skip counts, gaps and partial selection", () => {
    const model = summarize(dashboardEvidence(source, registered, run));
    expect(model).toMatchObject({ current: true, swept: false, skipped: 2, gaps: 1, rate: "100%", count: 3 });
    expect([...model.called]).toEqual(["get_page"]);
    expect([...model.excluded]).toEqual(["refresh_auth"]);
    expect(model.missing).toContain("Leftover sweep");
  });

  it("withholds totals and tool activity for other builds, duplicate stages, missing and unfinished runs", () => {
    for (const sample of [
      undefined, { ...run, sourceChanged: true }, { ...run, selectedStages: [name, name] },
      { ...run, source: { ...source, dirty: true } }, { ...run, complete: false },
      { ...run, selectedStages: [name, "Leftover sweep"] }, { ...run, finishedAt: undefined },
    ]) {
      const model = summarize(dashboardEvidence(source, registered, sample));
      expect(model).toMatchObject({ current: false, swept: false, rate: "—", count: 0 });
      expect(model.called.size + model.excluded.size).toBe(0);
    }
  });

  it("never rounds a failed assertion up to 100% or accepts contradictory passing evidence", () => {
    const contradictory = { ...run, stages: { [name]: { ...stage, assertions: { passed: 9999, total: 10000 } } } };
    const model = summarize(dashboardEvidence(source, registered, contradictory));
    expect(model).toMatchObject({ tone: "danger", rate: "99.9%" });
    expect(() => requireReleaseEvidence(contradictory, source, [name])).toThrow();
  });
});
