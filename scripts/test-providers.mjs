// Optional integration checks. Do not expose operator configuration to the fixtures.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { join, resolve } from "node:path";

const npm = process.env.npm_execpath;
if (!npm) throw new Error("Run this check using npm run test:providers");
const root = resolve(import.meta.dirname, "..");
const tests = join(root, "tests", "providers");
const output = resolve(process.env.FUSEBASE_TEST_ARTIFACT_DIR || join(root, "scratch"));
mkdirSync(output, { recursive: true });
const fixture = mkdtempSync(join(output, "providers-"));
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(PATH|SYSTEMROOT|WINDIR|TEMP|TMP|TMPDIR|LANG|NO_COLOR)$/i.test(key)));
env.FUSEBASE_DATA_DIR = join(fixture, "data");
env.FUSEBASE_NO_DOTENV = "1";
env.FUSEBASE_GUIDES_DIR = join(fixture, "guides");

for (const name of ["package.json", "package-lock.json"]) {
  copyFileSync(join(tests, name), join(fixture, name));
}
execFileSync(process.execPath, [npm, "ci", "--ignore-scripts", "--no-audit", "--no-fund", "--no-bin-links"], {
  cwd: fixture, windowsHide: true, timeout: 180_000, stdio: "inherit",
});

// Separate processes isolate the TLS trust list and the OpenTelemetry provider.
for (const check of ["oauth", "telemetry"]) {
  execFileSync(process.execPath, ["--import", "tsx", join(tests, check + ".mjs"), fixture], {
    cwd: root, env, windowsHide: true, timeout: 45_000, stdio: "inherit",
  });
}
