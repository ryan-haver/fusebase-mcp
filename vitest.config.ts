import { defineConfig } from "vitest/config";
import { offlineEnvironment } from "./scripts/lib/test-stage-policy.js";

const isolated = offlineEnvironment(process.env);

export default defineConfig({
  test: {
    include: ["tests/unit/**/*.test.ts"],
    environment: "node",
    // lib0 probes localStorage on import. Exercise its server-side memory fallback on every Node version.
    execArgv: process.allowedNodeEnvironmentFlags.has("--no-experimental-webstorage") ? ["--no-experimental-webstorage"] : [],
    testTimeout: 20000,
    // A direct vitest run must also ignore local profile stores and configured credentials.
    env: {
      FUSEBASE_NO_DOTENV: "1",
      FUSEBASE_DATA_DIR: isolated.FUSEBASE_DATA_DIR!,
      FUSEBASE_GUIDES_DIR: isolated.FUSEBASE_GUIDES_DIR!,
      FUSEBASE_OP_ENVIRONMENT_ID: "",
      FUSEBASE_OP_SERVICE_ACCOUNT_TOKEN: "",
      FUSEBASE_MCP_URL: "",
      MCP_AUTH_TOKEN: "",
      LIVE_TOKEN_COVERAGE: "",
      FUSEBASE_GATE_TOKEN: "",
      FUSEBASE_DASHBOARDS_TOKEN: "",
      FUSEBASE_TOKEN: "",
      GATE_MCP_TOKEN: "",
      DASHBOARDS_MCP_TOKEN: "",
      FUSEBASE_COOKIE: "",
      FUSEBASE_SECRET_KEY: "",
    },
  },
});
