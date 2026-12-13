import { describe, expect, it } from "vitest";
import { classify, coverageMarkdown, coverageOptions, parseCoverage } from "../../scripts/lib/token-coverage.js";
import { withProof, type CoverageCall } from "../live/lib/token-coverage.js";

const call: CoverageCall = { suite: "database-e2e", tool: "add_database_row", write: true, ok: true };
const source = { commit: "a".repeat(40), sourceHash: "b".repeat(64), dirty: true };
const marker = { suite: call.suite, completed: true, finishedAt: "2026-12-01T00:00:00.000Z", source, runId: "id" };
const log = (...rows: unknown[]) => rows.map(row => JSON.stringify(row)).join("\r\n");

describe("token comparison reporting", () => {
  it("uses the explicit file before the environment even without --markdown", () => {
    const env = { LIVE_TOKEN_COVERAGE_FILE: "env.jsonl" };
    expect(coverageOptions(["chosen.jsonl"], env).input).toBe("chosen.jsonl");
    expect(coverageOptions(["--markdown", "x.md", "input.jsonl"], env)).toMatchObject({ markdown: "x.md", input: "input.jsonl" });
    expect(coverageOptions([], env).input).toBe("env.jsonl");
    expect(() => coverageOptions(["a", "b"], env)).toThrow();
    expect(() => coverageOptions(["--markdown"], env)).toThrow();
  });

  it("tracks exact write IDs independently of completion order", () => {
    const writes = new Map([
      [1, { id: 1, tool: call.tool, cleanup: true }],
      [2, { id: 2, tool: call.tool, proof: "fresh row" }],
      [3, { id: 3, tool: "create_page", proof: "different call" }],
    ]);
    expect(withProof({ ...call, writeId: 2 }, writes).verified).toBe("read-back");
    expect(withProof({ ...call, writeId: 1 }, writes).verified).toBe("cleanup");
    expect(withProof({ ...call, writeId: 3 }, writes).verified).toBe("unproven");
    expect(withProof({ ...call, writeId: 4 }, writes).verified).toBe("unproven");
  });

  it("distinguishes failures, inconclusive reads and local tools", () => {
    const failure = { ...call, ok: false, write: false };
    expect(classify("get_page", [failure]).status).toBe("FAILED");
    expect(classify("get_page", [{ ...failure, bothFailed: true }]).status).toBe("NOT EXERCISED");
    expect(classify("get_page", [failure, { ...failure, ok: true }]).status).toBe("PARTIAL");
    for (const name of ["search_tools", "switch_active_profile", "check_session_health", "fusebase_cli_status"]) {
      expect(classify(name, []).status).toBe("LOCAL");
    }
  });

  it("counts successful writes only with individual read-back", () => {
    const good = { ...call, verified: "read-back" as const };
    expect(classify(call.tool, [good]).status).toBe("WORKS");
    expect(classify(call.tool, [good, { ...call, verified: "exempt" }]).status).toBe("REQUEST ONLY");
    for (const verified of [undefined, "unproven", "cleanup"] as const) {
      expect(classify(call.tool, [good, { ...call, verified }]).status).toBe("UNPROVEN");
    }
  });

  it("keeps private diagnostics out of the rendered report and uses evidence time", () => {
    const failed = { ...call, ok: false, error: "private customer | table\nprivate URL", at: "private path" };
    const read = { ...call, write: false, tool: "list_dashboards" };
    const data = parseCoverage(log(failed, read, { ...marker, completed: false }));
    const report = coverageMarkdown(data, source);
    expect(report).toContain("1 of 2 exercised tools passed");
    expect(report).toContain(marker.finishedAt);
    expect(report).toContain("Incomplete run");
    expect(report).toContain(source.sourceHash);
    expect(report).not.toMatch(/private customer|private URL|private path|NEEDS COOKIE/);
    expect(coverageMarkdown(data, { ...source, commit: "c".repeat(40) })).toContain("Different or unverified source");
    expect(coverageMarkdown(parseCoverage(log(call, { suite: call.suite, completed: true })))).toContain("Historical log");
  });

  it("rejects mixed runs, changed source, truncated or invalid evidence", () => {
    for (const invalid of [
      "", "{broken", log(marker), log(call), log(call, { ...marker, suite: "other" }),
      log({ ...call, tool: "unknown" }, marker), log({ ...call, ok: "true" }, marker),
      log({ ...call, bothFailed: true }, marker), log(call, { ...marker, sourceChanged: true }),
      log(call, marker, call, { ...marker, runId: "other" }),
      log(call, marker, call, { ...marker, source: { ...source, sourceHash: "c".repeat(64) } }),
    ]) expect(() => parseCoverage(invalid)).toThrow();
  });
});
