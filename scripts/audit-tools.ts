import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { auditLiveContracts } from "./lib/live-contracts.js";
import { inventoryText, renderToolReference, toolReference } from "./lib/tool-reference.js";
import { version } from "../src/version.js";

const args = process.argv.slice(2);
if (args.some(arg => arg !== "--write")) throw new Error("Use npm run test:audit or npm run docs:tools.");
const write = args.includes("--write");
const reference = await toolReference();
const file = new URL("../docs/TOOLS.md", import.meta.url);
const rendered = renderToolReference(reference);
const read = (path: URL) => readFileSync(path, "utf8").replace(/\r\n/g, "\n");
if (write) writeFileSync(file, rendered, "utf8");

const { checked, problems } = auditLiveContracts(reference.tools);
if (!existsSync(file) || read(file) !== rendered) problems.push("docs/TOOLS.md is out of date. Run npm run docs:tools.");
const readme = read(new URL("../README.md", import.meta.url));
if (!readme.includes(inventoryText(reference)) || !readme.includes("](docs/TOOLS.md)")) {
  problems.push(`Link docs/TOOLS.md in README.md and include "${inventoryText(reference)}".`);
}
for (const path of [".claude-plugin/plugin.json", ".codex-plugin/plugin.json", "manifest.json", "plugin.json", "package-lock.json"]) {
  const file = JSON.parse(read(new URL(`../${path}`, import.meta.url)));
  if (file.version !== version || (file.packages && file.packages[""].version !== version)) {
    problems.push(`Update ${path} to ${version}.`);
  }
}
const withOutput = reference.tools.filter(item => item.outputSchema).length;
if (reference.tools.some(item => !item.outputs.length)) problems.push('Every tool needs at least one required structured output.');
if (withOutput !== reference.tools.length) {
  problems.push("Missing output contracts for " + reference.tools.filter(item => !item.outputSchema).map(item => item.name).join(", "));
}
console.log(`Checked ${checked} literal live-suite calls without contacting FuseBase.`);
console.log(`${inventoryText(reference)}, ${withOutput} declared output schemas.`);
console.log(`${write ? "Generated" : "Checked"} docs/TOOLS.md against server registration and parameter descriptions.`);
if (problems.length) {
  for (const error of problems) console.error(error);
  process.exitCode = 1;
} else console.log("Tool audit passed.");
