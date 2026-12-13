import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { Snapshot } from "../apps/client-portal-dashboard/apps/status-dashboard/src/lib/model.js";
import { sourceIdentity } from "./lib/evidence.js";
import { dashboardDiscovery } from "./lib/dashboard-discovery.js";
import { dashboardEvidence, recordedRun } from "./lib/dashboard-evidence.js";
import { listGuideSections, loadGuideIndex } from "../src/guide-loader.js";
import { atomicWrite } from "../src/runtime-data.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true }).trim();
const source = sourceIdentity(root);
const run = recordedRun(join(root, ".cache/test-results.json"));
const catalog = await dashboardDiscovery();
const evidence = dashboardEvidence(source, new Set(catalog.tools.map(t => t.name)), run);
const history = z.object({
  releases: z.array(z.object({
    tag: z.string().regex(/^v\d+\.\d+\.\d+$/), commit: z.string().regex(/^[a-f0-9]{40}$/),
    total: z.int().positive(), core: z.int().positive(),
  })).nonempty(),
  baseline: z.array(z.string().regex(/^[a-z0-9_]+$/)),
}).parse(JSON.parse(readFileSync(join(root, "scripts/lib/dashboard-history.json"), "utf8")));
const changelog = readFileSync(join(root, "CHANGELOG.md"), "utf8");
const dates = new Map([...changelog.matchAll(/^## (\d+\.\d+\.\d+) — (\d{4}-\d{2}-\d{2})/gm)].map(m => ["v" + m[1], m[2]]));
if (history.releases.at(-1)?.total !== new Set(history.baseline).size) throw new Error("Invalid tool comparison baseline");
const releases = history.releases.map(release => {
  const date = dates.get(release.tag);
  if (!date) throw new Error("Missing release date for " + release.tag);
  return { ...release, date };
});

// Subject lines and immutable links from the first-parent history of the built revision only.
const commits = git("log", "--first-parent", "-12", "--format=%H%x00%cI%x00%s", source.commit).split(/\r?\n/).map(line => {
  const [hash, date, subject] = line.split("\0");
  return { hash, date, subject: subject.slice(0, 200) };
});
const guides = loadGuideIndex();
const data: Snapshot = {
  ...catalog, evidence, updated: new Date().toISOString(), branch: git("branch", "--show-current") || "detached HEAD",
  commits, history: { releases, baseline: history.baseline },
  guideCount: guides.length, guideSections: listGuideSections(guides).length,
};
// The CLI may rebuild the SPA. Pin both builds to the reviewed release and
// never let another concurrent test run silently replace the published results.
const expected = process.env.FUSEBASE_DASHBOARD_RELEASE;
if (expected) {
  const release = z.object({
    commit: z.literal(source.commit), sourceHash: z.literal(source.sourceHash),
    evidenceRunId: z.uuid(), buildId: z.uuid(), updated: z.iso.datetime(),
  }).parse(JSON.parse(expected));
  if (evidence.status !== "current" || evidence.runId !== release.evidenceRunId ||
      evidence.checks.some(stage => stage.status !== "passed")) {
    throw new Error("Dashboard sources or evidence changed after preflight");
  }
  data.updated = release.updated;
}
const output = process.argv.find(arg => arg.startsWith("--output="))?.slice(9);
const outputPath = output ? resolve(output) : join(root, "apps/client-portal-dashboard/apps/status-dashboard/src/data/project-status.json");
mkdirSync(dirname(outputPath), { recursive: true });
atomicWrite(outputPath, JSON.stringify(data, null, 2) + "\n");
console.log(`Dashboard v${data.version} at ${source.commit.slice(0, 8)} · SDK ${data.protocol.sdk.server} · ${data.tools.length} tools · ${data.prompts.length} prompts`);
console.log(`Selected stages: ${evidence.checks.length} (${evidence.status}). Output: ${outputPath}`);
