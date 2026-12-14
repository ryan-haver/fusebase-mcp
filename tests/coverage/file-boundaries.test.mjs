import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { basename } from "node:path";
import { afterEach, it, vi } from "vitest";
import { receiveAttachment } from "../../src/attachments.js";
import { scratch } from "./scratch.mjs";

// Simulate a permission denial even if this test runs as an administrator.
vi.mock("node:fs/promises", async (load) => {
  const fs = await load();
  function restricted(path) {
    if (basename(path) === "unavailable") throw Object.assign(Error("Access denied"), { code: "EACCES" });
  }
  return {
    ...fs,
    mkdir: async (path, ...args) => {
      restricted(path);
      return fs.mkdir(path, ...args);
    },
    lstat: async (path, ...args) => {
      restricted(path);
      return fs.lstat(path, ...args);
    },
  };
});

const root = scratch("file-boundaries");
afterEach(() => vi.unstubAllEnvs());

it.each(["unavailable/file.txt", "unavailable"])(
  "cancels an unread download if access to %s is denied",
  async (toFile) => {
    vi.stubEnv("FUSEBASE_DOWNLOAD_DIR", root);
    const cancel = vi.fn();
    const res = new Response(new globalThis.ReadableStream({ cancel }));
    await assert.rejects(receiveAttachment(res, { toFile, overwrite: true }), { code: "EACCES" });
    assert.equal(cancel.mock.calls.length, 1);
    assert.deepEqual(readdirSync(root), []);
  },
);
