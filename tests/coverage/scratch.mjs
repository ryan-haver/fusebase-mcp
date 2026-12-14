import { afterAll } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

/** Limit each suite to a new subdirectory of the requested offline artifact root. */
export function scratch(label) {
  const root = resolve(process.env.FUSEBASE_TEST_ARTIFACT_DIR || tmpdir());
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "fusebase-" + label + "-"));
  if (dirname(dir) !== root) throw new Error("Invalid test folder");
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
