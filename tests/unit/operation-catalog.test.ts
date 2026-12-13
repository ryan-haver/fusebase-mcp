import { describe, expect, it, vi } from "vitest";
import { verifyOperationCatalog } from "../live/lib/operation-catalog.js";
import { fakeClient, startServer } from "./helpers/server.js";

const entries = Array.from({ length: 205 }, (_, index) => ({
  name: "item" + index, title: "title " + index, description: "test operation", schemaVersion: "test", dangerous: false,
}));

describe("live operation catalog verifier", () => {
  it("checks all pages without executing an upstream operation", async () => {
    const toolsList = vi.fn(async () => entries);
    const toolCall = vi.fn();
    const session = await startServer(fakeClient({ gateBridge: { toolsList, toolCall } }), { tier: "all" });
    try {
      await expect(verifyOperationCatalog(session.mcp, "dashboards")).resolves.toBe("item0");
      expect(toolsList).toHaveBeenCalledTimes(3);
      expect(toolsList).toHaveBeenCalledWith("dashboards");
      expect(toolCall).not.toHaveBeenCalled();
    } finally { await session.close(); }
  });

  it("detects catalog changes, repeated names and a danger flag on an assumed read", async () => {
    const toolsList = vi.fn().mockResolvedValueOnce(entries).mockResolvedValueOnce(entries.slice(1))
      .mockResolvedValueOnce([entries[0], entries[0]])
      .mockResolvedValueOnce([{ name: "listIsolatedStoreRevisions", dangerous: true }]);
    const session = await startServer(fakeClient({ gateBridge: { toolsList } }), { tier: "all" });
    try {
      await expect(verifyOperationCatalog(session.mcp, "gate")).rejects.toThrow("Restart from offset 0");
      await expect(verifyOperationCatalog(session.mcp, "gate")).rejects.toThrow("unique operations");
      await expect(verifyOperationCatalog(session.mcp, "gate")).rejects.toThrow("direct read policy");
    } finally { await session.close(); }
  });
});
