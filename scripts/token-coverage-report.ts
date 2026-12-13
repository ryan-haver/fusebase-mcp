/** Render a token comparison log without starting a server or loading credentials. */
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { sourceIdentity } from "./lib/evidence.js";
import { coverageMarkdown, coverageOptions, parseCoverage } from "./lib/token-coverage.js";
import { publicErrorMessage } from "../src/error-redaction.js";

const usage = "npm run coverage:tokens -- [coverage.jsonl] [--markdown NEW-REPORT.md]";

function main() {
  const { input, markdown, help } = coverageOptions(process.argv.slice(2), process.env);
  if (help) return console.log(usage);
  const size = statSync(input, { throwIfNoEntry: false });
  if (!size?.isFile()) throw new Error("Choose a token comparison JSONL file or set LIVE_TOKEN_COVERAGE_FILE.");
  if (size.size > 32 * 1024 * 1024) throw new Error("The log exceeds 32 MiB. Supply a single run.");
  const data = parseCoverage(readFileSync(input, "utf8"));
  const current = data.source ? sourceIdentity(resolve(import.meta.dirname, "..")) : undefined;
  const report = coverageMarkdown(data, current);
  if (markdown) {
    if (!/\.md$/i.test(markdown)) throw new Error("Choose a new .md file for the report.");
    writeFileSync(markdown, report, { flag: "wx", mode: 0o600 });
  }
  process.stdout.write(report);
}

try { main(); }
catch (error) {
  const exists = error instanceof Error && "code" in error && error.code === "EEXIST";
  console.error(exists ? "A report already exists. Choose a new .md path." : publicErrorMessage(error));
  console.error(usage);
  process.exitCode = 1;
}
