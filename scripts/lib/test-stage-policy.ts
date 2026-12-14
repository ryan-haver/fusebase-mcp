import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SourceIdentity } from "./evidence.js";

/** Archive local checks separately when preserving the dashboard's selected run. */
export function evidenceFiles(root: string, runId: string, archiveOnly: boolean, env: NodeJS.ProcessEnv) {
  const directory = archiveOnly ? env.FUSEBASE_TEST_ARTIFACT_DIR || join(root, "artifacts") : join(root, ".cache");
  return {
    archive: join(directory, "test-runs", runId + ".json"),
    latest: archiveOnly ? undefined : join(directory, "test-results.json"),
  };
}

/** Keep running independent offline checks. Start account testing only once all selected gates passed. */
export function beforeLive(
  results: ReadonlyArray<{ passed: boolean }>, original: SourceIdentity, current: SourceIdentity,
): string | undefined {
  if (results.some(result => !result.passed)) return "An offline check failed.";
  if (original.commit !== current.commit || original.sourceHash !== current.sourceHash) {
    return "The source changed after the run started.";
  }
  return undefined;
}

/** Even under op run, offline subprocesses only need toolchain settings and their own temp root. */
export function offlineEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (/^(?:FUSEBASE_|GATE_MCP_|DASHBOARDS_MCP_|MCP_|LIVE_|OP_)/i.test(key) && key !== "FUSEBASE_TEST_ARTIFACT_DIR") continue;
    result[key] = value;
  }
  result.FUSEBASE_NO_DOTENV = "1";
  const root = join(source.FUSEBASE_TEST_ARTIFACT_DIR || tmpdir(), "fusebase-offline-" + randomUUID());
  result.FUSEBASE_DATA_DIR = join(root, "data");
  result.FUSEBASE_GUIDES_DIR = join(root, "guides");
  return result;
}
