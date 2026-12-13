import { sourceIdentity, evidenceState, type EvidenceRun, type RecordedStage } from "./lib/evidence.js";
import * as fs from "fs";
import * as path from "path";
import { execSync } from "child_process";
import { fileURLToPath } from "url";
import { toolReference } from "./lib/tool-reference.js";
import { loadGuideIndex } from "../src/guide-loader.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const { tools: categorizedTools } = await toolReference();

// Git info
let gitCommit = "unknown";
let gitBranch = "master";
let gitDate = new Date().toISOString();

try {
  gitCommit = execSync("git rev-parse --short HEAD", { encoding: "utf-8" }).trim();
  gitBranch = execSync("git rev-parse --abbrev-ref HEAD", { encoding: "utf-8" }).trim();
  gitDate = execSync("git log -1 --format=%cd --date=iso-strict", { encoding: "utf-8" }).trim();
} catch (err) {
  console.warn("Could not retrieve git details:", err);
}

/**
 * Test results come from one explicitly selected run (.cache/test-results.json, written
 * by scripts/test-all.ts), never from hand-written figures. Stages that report no counts
 * (typecheck, lint, build, audit, sweep) appear with 0 assertions and their pass/fail status.
 */
const resultsPath = path.resolve(__dirname, "../.cache/test-results.json");
const source = sourceIdentity(path.resolve(__dirname, ".."));
let run: Partial<EvidenceRun> | undefined;
let recorded: Record<string, RecordedStage> = {};
try {
  run = JSON.parse(fs.readFileSync(resultsPath, "utf-8"));
  recorded = run?.stages ?? {};
} catch {
  console.warn(`No recorded test results at ${resultsPath}; run npm run test:offline first. Publishing no test figures.`);
}

const evidenceStatus = evidenceState(run, source);
const current = evidenceStatus === "current";
const stageNames = run?.selectedStages ?? [];
const testSuites = stageNames.map((name, i) => {
  const r = recorded[name];
  const extras = r ? [
    r.assertions ? `${r.assertions.passed}/${r.assertions.total} assertions passed` : undefined,
    r.skipped ? `${r.skipped} skipped` : undefined,
    r.knownGaps ? `${r.knownGaps} known gaps` : undefined,
  ].filter(Boolean) : [];
  return {
    id: i + 1,
    name,
    kind: r?.kind ?? "unknown",
    toolsCount: r?.tools ?? 0,
    assertionsPassed: r?.assertions?.passed ?? null,
    assertionsTotal: r?.assertions?.total ?? null,
    status: !r ? "not-run" : r.passed ? "passed" : "failed",
    evidenceStatus,
    description: r ? `${r.kind === "live" ? "Live sandbox" : "Offline"}; run ${r.runAt.slice(0, 16).replace("T", " ")} UTC on ${r.commit || "unknown commit"} (${r.secs}s)${extras.length ? ". " + extras.join(", ") : ""}.` : "Selected stage has no recorded result.",
  };
});
const totalAssertions = Object.values(current ? Object.fromEntries(stageNames.filter(name => recorded[name]).map(name => [name, recorded[name]])) : {}).reduce((acc, r) => acc + (r.assertions?.total ?? 0), 0);
const passedAssertions = Object.values(current ? Object.fromEntries(stageNames.filter(name => recorded[name]).map(name => [name, recorded[name]])) : {}).reduce((acc, r) => acc + (r.assertions?.passed ?? 0), 0);

const milestones = [
  { id: "m1", title: "Web App API Integration", status: "completed", date: "Sept 2026", description: "Integration with the FuseBase web app's APIs, SOCKS5 proxy relay, AES-256-GCM credential storage, and automated re-auth" },
  { id: "m2", title: "Collaborative Y.js WebSocket Engine", status: "completed", date: "Sept 2026", description: "Real-time non-destructive document append, subType 2 incremental updates, HTML/Markdown conversion" },
  { id: "m3", title: "Relational Database & Managed Templates", status: "completed", date: "Sept 2026", description: "Complete database engine: Kanban boards, cross-table relations, lookup columns, and CSV data pipelines" },
  { id: "m4", title: "Client Portal Hub Platform", status: "completed", date: "Sept 2026", description: "Whitelabel client portals, theme configuration, navigation trees, passwordless magic links" },
  { id: "m5", title: "ActivePieces Automations Integration", status: "completed", date: "Sept 2026", description: "72-piece automation connector library, flow execution trigger engine, and folder organization" },
  { id: "m6", title: "Multi-Agent Swarm Orchestration Engine", status: "completed", date: "Sept 2026", description: "Kanban state machine database for 6 agent roles (PM, Architect, Dev, QA, Review, DevOps)" },
  { id: "m7", title: "Endpoint Reference & Error Diagnostics", status: "completed", date: "Sept 2026", description: "Endpoint reference documenting live and retired endpoints, container diagnostics, and move_page fixes" },
  { id: "m8", title: "Write-Verified Live Test Suites", status: "completed", date: "Sept 2026", description: "Historical implementation milestone. Current verification status, selected stages and exceptions are on the Tests tab." },
  { id: "m9", title: "Official Remote Gate & Dashboards MCP Token Bridge", status: "completed", date: "Sept 2026", description: "Zero-browser direct API token connection to gate-mcp and dashboards-mcp over Streamable HTTP SSE with automatic tenant identity discovery and first-class token lifecycle management" },
  { id: "m10", title: "Token-Only Coverage Measured", status: "completed", date: "Sept 2026", description: "Historical September measurement: 14/129 remote tools. The later recorded measurement was 29/150; neither is current evidence for untested source. See docs/TOKEN-COVERAGE.md." },
  { id: "m11", title: "Universal Agent Guidance, Dual Stdio/SSE & Docker Containerization", status: "completed", date: "Sept 2026", description: "Standardized AGENTS.md & CLAUDE.md for zero context clutter, portable relative MCP configs, dual Stdio + HTTP/SSE network transports with /health endpoint, and lightweight multi-stage Docker packaging" },
];

const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../package.json"), "utf-8"));
const appVersion = pkg.version || "1.0.0";
const guides = loadGuideIndex();

const projectStatusData = {
  project: "FuseBase MCP Server",
  version: appVersion,
  lastUpdated: new Date().toISOString(),
  git: {
    commit: gitCommit,
    branch: gitBranch,
    commitDate: gitDate,
  },
  protocol: {
    specification: "JSON-RPC 2.0",
    compliance: "RFC 6570",
    status: "UNVERIFIED",
  },
  summary: {
    totalTools: categorizedTools.length,
    coreTools: categorizedTools.filter((t) => t.tier === "core").length,
    extendedTools: categorizedTools.filter((t) => t.tier === "extended").length,
    totalSuites: testSuites.length,
    totalAssertions,
    passedAssertions,
    passRatePercent: totalAssertions ? Math.round((passedAssertions / totalAssertions) * 1000) / 10 : null,
    documentationGuides: guides.length,
    documentationSections: new Set(guides.map((guide) => guide.section)).size,
  },
  evidence: { status: evidenceStatus, runId: run?.runId ?? null, source, recordedSource: run?.source ?? null, selectedStages: stageNames, complete: run?.complete ?? false, startedAt: run?.startedAt ?? null, finishedAt: run?.finishedAt ?? null, cloud: "UNVERIFIED" },
  testSuites,
  milestones,
  tools: categorizedTools,
};

const outputArg = process.argv.find(arg => arg.startsWith("--output="))?.slice(9);
const outputDir = outputArg ? path.dirname(path.resolve(outputArg)) : path.resolve(__dirname, "../apps/client-portal-dashboard/apps/status-dashboard/src/data");
fs.mkdirSync(outputDir, { recursive: true });
const outputPath = outputArg ? path.resolve(outputArg) : path.join(outputDir, "project-status.json");
fs.writeFileSync(outputPath, JSON.stringify(projectStatusData, null, 2), "utf-8");

console.log(`✅ Generated project status data:`);
console.log(`   - Output: ${outputPath}`);
console.log(`   - Total Tools: ${projectStatusData.summary.totalTools} (${projectStatusData.summary.coreTools} Core, ${projectStatusData.summary.extendedTools} Extended)`);
const recordedTotals = testSuites.reduce((a, s) => ({
  passed: a.passed + (s.assertionsPassed ?? 0), total: a.total + (s.assertionsTotal ?? 0),
}), { passed: 0, total: 0 });
console.log(`   - Selected stages: ${testSuites.length} (${evidenceStatus} evidence)`);
if (recordedTotals.total) console.log(`   - Recorded assertions passed: ${recordedTotals.passed}/${recordedTotals.total}`);
if (!current) console.log("   - Release totals withheld until a complete run on the current clean commit.");
console.log(`   - Git Commit: ${gitCommit} (${gitBranch})`);
