import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { fakeClient, startServer } from "./helpers/server.js";
import { verifyProtocol } from "../live/lib/protocol-contract.js";

vi.mock("../../src/config.js", async importOriginal => ({
  ...await importOriginal<typeof import("../../src/config.js")>(),
  loadEnvironment: async () => {},
}));

it("passes the live discovery, guide, prompt, tier and notification checks offline", async () => {
  const dir = mkdtempSync(join(process.env.FUSEBASE_TEST_ARTIFACT_DIR || tmpdir(), "fusebase-protocol-"));
  vi.stubEnv("FUSEBASE_GUIDES_DIR", dir);
  let session: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    mkdirSync(join(dir, "pages"));
    writeFileSync(join(dir, "pages", "create.md"), "# Creating pages\nBegin with a title.");
    session = await startServer(fakeClient({
      listWorkspaces: async () => [{ workspaceId: "workspace" }],
      listAutomationPieces: async () => [],
    }), { listen: false });
    await verifyProtocol(session.mcp, "workspace");
    expect(session.catalog.status().tier).toBe("all");
  } finally {
    await session?.close();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});
