/** Compare observations to the registered inventory. Never publish upstream messages or record contents. */
import { parseArgs } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectionNames } from "../../src/tool-connections.js";
import { comparison, isLocalTool, SESSION_TOOLS, suiteResult, type CoverageCall } from "../../tests/live/lib/token-coverage.js";
import type { SourceIdentity } from "./evidence.js";

export function coverageOptions(args: string[], env: NodeJS.ProcessEnv) {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true, strict: true,
    options: { markdown: { type: "string" }, help: { type: "boolean", short: "h" } },
  });
  if (positionals.length > 1 || values.markdown === "" || positionals[0] === "") {
    throw new Error("Use a single JSONL input and an optional --markdown output path.");
  }
  const input = positionals[0] || env.LIVE_TOKEN_COVERAGE_FILE || join(tmpdir(), "fusebase-token-coverage.jsonl");
  return { ...values, input };
}

export function parseCoverage(text: string) {
  const names = new Set(connectionNames());
  const calls: CoverageCall[] = [];
  const suites: ReturnType<typeof suiteResult.parse>[] = [];
  let openSuite: string | undefined;
  for (const [i, line] of text.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    const invalid = () => new Error("Invalid coverage record at line " + (i + 1) + ". Check the original private log.");
    let data: unknown;
    try { data = JSON.parse(line); } catch { throw invalid(); }
    if (!data || typeof data !== "object") throw invalid();
    if ("tool" in data) {
      const result = comparison.safeParse(data);
      if (!result.success || "completed" in data || !names.has(result.data.tool)) throw invalid();
      if (openSuite && openSuite !== result.data.suite) throw invalid();
      openSuite = result.data.suite;
      calls.push(result.data);
    } else {
      const result = suiteResult.safeParse(data);
      if (!result.success || (openSuite && result.data.suite !== openSuite)) throw invalid();
      suites.push(result.data);
      openSuite = undefined;
    }
  }
  if (openSuite || !suites.length || !calls.length) throw new Error("Empty or incomplete comparison log. Each suite must end with a completion record.");
  if (suites.some(s => s.sourceChanged)) throw new Error("Source changed during comparison. Keep the log and rerun against unchanged source.");
  const sources = new Set(suites.map(s => s.source && [s.source.commit, s.source.sourceHash, s.source.dirty].join("/")));
  const runs = new Set(suites.map(s => s.runId));
  if (sources.size > 1 || runs.size > 1) throw new Error("Coverage combines different runs or sources. Supply one consistent comparison log.");
  return { calls, suites, source: suites[0].source };
}

const order = ["FAILED", "PARTIAL", "UNPROVEN", "REQUEST ONLY", "WORKS", "NOT EXERCISED", "LOCAL"] as const;
type Status = typeof order[number];
export function classify(tool: string, records: CoverageCall[]): { status: Status; detail: string } {
  if (SESSION_TOOLS.has(tool) || isLocalTool(tool)) return { status: "LOCAL", detail: "Outside the comparison" };
  const calls = records.filter(c => !c.bothFailed);
  if (!calls.length) return { status: "NOT EXERCISED", detail: records.length ? "Reads failed in both modes" : "" };
  const ok = calls.filter(c => c.ok);
  if (!ok.length) return {
    status: "FAILED", detail: calls.some(c => c.write) ? "Unconfirmed mutation. Reconcile the journal" : "Check the private log for the cause",
  };
  if (ok.length < calls.length) return { status: "PARTIAL", detail: `${ok.length} of ${calls.length} requests succeeded` };
  const writes = ok.filter(c => c.write);
  if (writes.some(c => !c.verified || c.verified === "unproven")) return { status: "UNPROVEN", detail: "Missing write proof" };
  if (writes.some(c => c.verified === "cleanup")) return { status: "UNPROVEN", detail: "Separate cleanup evidence required" };
  if (writes.some(c => c.verified === "exempt")) return { status: "REQUEST ONLY", detail: "At least one write was exempt from read-back" };
  return { status: "WORKS", detail: writes.length ? "Writes verified by read-back" : "Read requests only" };
}

export function coverageMarkdown(data: ReturnType<typeof parseCoverage>, current?: SourceIdentity) {
  const { calls, suites, source } = data;
  const results = connectionNames().map(tool => ({ tool, ...classify(tool, calls.filter(call => call.tool === tool)) }));
  results.sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status) || a.tool.localeCompare(b.tool, "en"));
  const counts = (status: Status) => results.filter(r => r.status === status).length;
  const hosted = results.length - counts("LOCAL");
  const measured = hosted - counts("NOT EXERCISED");
  if (!measured) throw new Error("No comparable hosted requests in the supplied log.");
  const out = ["# Token-only tool coverage", ""];
  if (!source) out.push("**Historical log.** The runner recorded no source identity. The table uses the current tool inventory.", "");
  else {
    const same = current && source.commit === current.commit && source.sourceHash === current.sourceHash;
    if (!same) out.push("**Different or unverified source.** These observations do not establish coverage for this checkout.", "");
    out.push(`Measured source \`${source.commit}\` with SHA-256 \`${source.sourceHash}\` (${source.dirty ? "working tree" : "clean checkout"}).`, "");
  }
  if (suites.some(s => !s.completed)) out.push("**Incomplete run.** At least one suite stopped early or did not prove all writes.", "");
  out.push("## Observations", "");
  for (const s of suites) out.push(`- \`${s.suite}\` · ${s.completed ? "completed" : "incomplete"} · ${s.finishedAt ?? "time unrecorded"}`);
  out.push("", `**${counts("WORKS")} of ${measured} exercised tools passed** with tokens alone. The current inventory includes ${hosted} comparable tools out of ${results.length}.`,
    "", order.map(status => `${status} (${counts(status)})`).join(" · "), "",
    "These results cover the recorded cases. A failure alone cannot establish a cookie requirement. Read requests include read-only uses of mixed tools. A successful write needs independent read-back. Check the private run log and cleanup evidence before relying on these results.",
    "", "| Tool | Status | Detail |", "| --- | --- | --- |");
  for (const row of results) out.push(`| \`${row.tool}\` | ${row.status} | ${row.detail} |`);
  return out.join("\n") + "\n";
}
