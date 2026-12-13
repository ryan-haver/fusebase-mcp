import { stripVTControlCharacters } from "node:util";

/** What a test stage reported about itself, parsed from its output (see scripts/test-all.ts). */
export interface StageCounts {
  assertions?: { passed: number; total: number };
  skipped?: number;
  knownGaps?: number;
  tools?: number;
  calledTools?: string[];
  skippedTools?: string[];
}

/** Read the counts from a live suite's closing line (tests/live/lib/harness.ts) or vitest's summary. */
export function parseCounts(output: string): StageCounts {
  output = stripVTControlCharacters(output);
  const live = [...output.matchAll(/(\d+)\/(\d+) assertions passed, (\d+) skipped, (\d+) known gaps, (\d+) tools exercised/g)].pop();
  if (live) {
    const [passed, total, skipped, knownGaps, tools] = live.slice(1).map(Number);
    const activity = /^MCP_CALLED=([a-z0-9_,]*)\r?\nMCP_SKIPPED=([a-z0-9_,]*)\s*$/.exec(output.slice(output.lastIndexOf("MCP_CALLED=")));
    const names = (text: string) => [...new Set(text.split(",").filter(Boolean))];
    return {
      assertions: { passed, total }, skipped, knownGaps, tools,
      ...(activity && names(activity[1]).length === tools && { calledTools: names(activity[1]), skippedTools: names(activity[2]) }),
    };
  }
  const liveFailed = [...output.matchAll(/FAILED after (\d+)\/(\d+) assertions/g)].pop();
  if (liveFailed) return { assertions: { passed: Number(liveFailed[1]), total: Number(liveFailed[2]) } };
  const vitest = [...output.matchAll(/^[ \t]*Tests[ \t]+(.*?)\((\d+)\)[ \t]*$/gm)].pop();
  if (vitest) {
    const passed = Number(/(\d+) passed/.exec(vitest[1])?.[1] ?? 0);
    const expectedFail = Number(/(\d+) expected fail/.exec(vitest[1])?.[1] ?? 0);
    const skipped = Number(/(\d+) skipped/.exec(vitest[1])?.[1] ?? 0) + Number(/(\d+) todo/.exec(vitest[1])?.[1] ?? 0);
    // Expected failures are known bugs pinned with it.fails: they pass by failing.
    return {
      assertions: { passed: passed + expectedFail, total: Number(vitest[2]) - skipped },
      ...(skipped ? { skipped } : {}), ...(expectedFail ? { knownGaps: expectedFail } : {}),
    };
  }
  return {};
}
