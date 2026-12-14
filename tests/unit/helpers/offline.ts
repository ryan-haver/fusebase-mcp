import { offlineEnvironment } from "../../../scripts/lib/test-stage-policy.js";

// Vitest merges test.env into each worker's inherited environment. Match the
// offline runner even when a developer starts Vitest from an authenticated shell.
const allowed = offlineEnvironment(process.env);
for (const key of Object.keys(process.env)) {
  if (key !== "FUSEBASE_TEST_PROTOCOL" && !Object.hasOwn(allowed, key)) delete process.env[key];
}
// Give each file an independent cache, even with multiple workers in one run.
process.env.FUSEBASE_DATA_DIR = allowed.FUSEBASE_DATA_DIR!;
process.env.FUSEBASE_GUIDES_DIR = allowed.FUSEBASE_GUIDES_DIR!;
process.env.FUSEBASE_NO_DOTENV = "1";
