/**
 * DOC-1: the status dashboard's test figures come from real test output, parsed here.
 */
import { describe, expect, it } from "vitest";
import { parseCounts } from "../../scripts/lib/stage-counts.js";

describe("parseCounts", () => {
  it("reads a live suite's closing line", () => {
    const out = "...\n✅ Database & relational live suite: 369/369 assertions passed, 0 skipped, 1 known gaps, 41 tools exercised (41.1s)\n";
    expect(parseCounts(out)).toEqual({ assertions: { passed: 369, total: 369 }, skipped: 0, knownGaps: 1, tools: 41 });
  });

  it("records only complete tool activity with no skip reasons or account data", () => {
    const out = "Live: 12/12 assertions passed, 2 skipped, 0 known gaps, 1 tools exercised (0.1s)\n";
    const activity = "MCP_CALLED=list_pages\r\nMCP_SKIPPED=refresh_auth,refresh_auth\r\n";
    expect(parseCounts(out + "local diagnostics\n" + activity)).toMatchObject({ calledTools: ["list_pages"], skippedTools: ["refresh_auth"] });
    for (const invalid of [activity + "more", activity.replace("list_pages", "a,b"), activity.replace("refresh_auth", "private note")]) {
      expect(parseCounts(out + invalid)).not.toHaveProperty("calledTools");
    }
  });

  it("reads how far a failed live suite got", () => {
    const out = "❌ Live data validation FAILED after 445/446 assertions:\n ❌ Assertion failed: ...";
    expect(parseCounts(out)).toEqual({ assertions: { passed: 445, total: 446 } });
  });

  it("reads vitest's summary, counting expected failures as known gaps", () => {
    expect(parseCounts("      Tests  382 passed | 6 expected fail (388)\n")).toEqual({ assertions: { passed: 388, total: 388 }, knownGaps: 6 });
    expect(parseCounts("      Tests  2 failed | 380 passed (382)\n")).toEqual({ assertions: { passed: 380, total: 382 } });
  });

  it("records platform skips and pending tests separately from executed assertions", () => {
    expect(parseCounts("\u001b[1m Tests \u001b[0m 968 passed | 2 skipped (970)\r\n")).toEqual({
      assertions: { passed: 968, total: 968 }, skipped: 2,
    });
    expect(parseCounts("Tests  1 failed | 8 passed | 1 todo (10)\n")).toEqual({
      assertions: { passed: 8, total: 9 }, skipped: 1,
    });
  });

  it("returns nothing for stages that print no counts", () => {
    expect(parseCounts("Found 0 errors.")).toEqual({});
  });
});
