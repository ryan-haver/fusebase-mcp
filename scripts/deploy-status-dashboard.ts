/** Publish the tested source to the existing visitor app, then verify the hosted bundle. */
import { execFileSync, execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { openVerificationBrowser, verifyDashboardBrowser } from "./lib/dashboard-browser.js";
import { atomicWrite } from "../src/runtime-data.js";
import { recordedRun } from "./lib/dashboard-evidence.js";
import { requireReleaseEvidence, sourceIdentity } from "./lib/evidence.js";
import { OFFLINE } from "./lib/test-stages.js";
import { verifyRelease, type ReleaseManifest } from "./lib/deployment-verification.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const product = join(root, "apps/client-portal-dashboard");
const spa = join(product, "apps/status-dashboard");
const target = "https://fusebase-mcp.thefusebase.app/";
const appId = "n5ztefbfocrdqizq";
const destination = z.object({
  productId: z.literal("3levnl9diecglj2a"),
  env: z.literal("prod"),
  apps: z.tuple([z.object({
    id: z.literal(appId), path: z.literal("apps/status-dashboard"), subdomain: z.literal("fusebase-mcp"),
    build: z.object({ command: z.literal("npm run build"), outputDir: z.literal("dist") }),
  })]),
});

function preflight() {
  const config = JSON.parse(readFileSync(join(product, "fusebase.json"), "utf8"));
  if (!destination.safeParse(config).success) throw new Error("Unexpected dashboard app, product, domain or build configuration");
  const source = sourceIdentity(root);
  if (source.dirty) throw new Error("Deployment requires a clean committed source tree");
  const run = recordedRun(join(root, ".cache/test-results.json"));
  if (!run?.finishedAt) throw new Error("A finished validation run is required before deployment");
  requireReleaseEvidence(run, source, OFFLINE.map(stage => stage.name));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true }).trim();
  const branch = git("branch", "--show-current");
  if (!branch || git("ls-remote", "origin", "refs/heads/" + branch).split(/\s+/)[0] !== source.commit) {
    throw new Error("Push this exact commit before deploying");
  }
  return { commit: source.commit, sourceHash: source.sourceHash, evidenceRunId: run.runId };
}

async function main() {
  console.log("[1/4] Checking app, source, pushed revision and validation run");
  const release: ReleaseManifest = { ...preflight(), buildId: randomUUID() };
  const env = { ...process.env, FUSEBASE_DASHBOARD_RELEASE: JSON.stringify({ ...release, updated: new Date().toISOString() }) };
  atomicWrite(join(spa, "public/release.json"), JSON.stringify(release));
  console.log("[2/4] Building and testing the dashboard");
  execSync("npm run build", { cwd: spa, stdio: "inherit", env });
  execSync("npm run lint", { cwd: spa, stdio: "inherit" });
  execSync("npm run test:dashboard", { cwd: root, stdio: "inherit" });
  const browser = await openVerificationBrowser();
  try {
    const check = preflight();
    if (check.commit !== release.commit || check.sourceHash !== release.sourceHash || check.evidenceRunId !== release.evidenceRunId) {
      throw new Error("Source or evidence changed during dashboard validation");
    }
    console.log("[3/4] Deploying just the FuseBase MCP dashboard");
    execFileSync("fusebase", ["deploy", "--app", appId, "--skip-store-provision"], {
      cwd: product, stdio: "inherit", env, windowsHide: true,
    });
    console.log("[4/4] Checking manifest, rendered source, run, validation and mobile tool link");
    await verifyRelease(target, release);
    await verifyDashboardBrowser(browser, target, release);
    console.log("Verified dashboard build " + release.buildId + " at " + target);
  } finally { await browser.close(); }
}

main().catch(error => {
  console.error("Dashboard deployment failed", error instanceof Error ? error.message : "Unknown error");
  process.exitCode = 1;
});
