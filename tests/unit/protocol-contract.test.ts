import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { fakeClient, startServer } from "./helpers/server.js";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { closeTasks } from "../../src/mcp-tasks.js";
import { taskTransport } from "../../src/task-subscriptions.js";
import { createFusebaseServer } from "../../src/server.js";
import { observePage, pageTaskClient } from "../live/lib/page-observer.js";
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

it.each(["current", "delayed", "unrelated", "stuck"])("checks live task and event hashes with a %s replica", async replica => {
  const before = "<p>Original</p>";
  const after = before + "<p>Appended</p>";
  let reads = 0;
  const readPageDocument = vi.fn(async () => {
    await new Promise(resolve => setTimeout(resolve, 20));
    reads++;
    let text = after;
    if (reads === 1 || replica === "stuck" || (replica === "delayed" && reads === 2)) text = before;
    if (replica === "unrelated" && reads === 2) text = "<p>Other page</p>";
    return { format: "html", text };
  });
  const { server } = createFusebaseServer({
    buildClient: () => fakeClient({ readPageDocument }), readOnly: true, taskAfterMs: 1, events: true,
  });
  const client = pageTaskClient();
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const connection = serveStdio(() => server, { transport: taskTransport(remote, server) });
  try {
    await client.connect(local);
    const { tools } = await client.listTools();
    expect(tools.every(t => t.annotations?.readOnlyHint)).toBe(true);
    const check = await observePage(client, "ws", "page", before, async ms => {
      await new Promise(resolve => setTimeout(resolve, Math.min(ms, 10)));
    });
    if (replica === "unrelated" || replica === "stuck") {
      await expect(check(after)).rejects.toThrow("task returned the appended page");
      expect(readPageDocument).toHaveBeenCalledTimes(replica === "unrelated" ? 2 : 7);
    } else {
      await check(after);
      expect(readPageDocument).toHaveBeenCalledTimes(replica === "delayed" ? 4 : 3);
    }
  } finally { closeTasks(server); await client.close(); await connection.close(); }
});
