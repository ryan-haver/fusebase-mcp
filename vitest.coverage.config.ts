import { join } from "node:path";
import { defineConfig, mergeConfig } from "vitest/config";
import base from "./vitest.config.js";

// Merge with the ordinary suite to keep its credential isolation and its tests.
export default mergeConfig(
  base,
  defineConfig({
    test: {
      testTimeout: 60000,
      coverage: {
        enabled: true,
        provider: "v8",
        include: ["src/**/*.ts"],
        reportsDirectory: join(process.env.FUSEBASE_TEST_ARTIFACT_DIR || "artifacts", "coverage"),
        clean: false,
        reporter: ["text-summary", "json-summary", "json", "html"],
        thresholds: {
          lines: 100,
          statements: 99.8,
          functions: 100,
          branches: 96.5,
          "src/tools/**/*.ts": { 100: true },
        },
      },
    },
  }),
);
