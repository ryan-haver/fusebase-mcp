/**
 * Prompts that pull workspace context must read the client's real response shapes
 * (listPages → { items }, getRecentPages → { notes }, getTags → { tags }); they treated
 * each as a bare array, so the context was always empty.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { fakeClient, startServer } from "./helpers/server.js";

let close: (() => Promise<void>) | undefined;
afterEach(async () => { await close?.(); close = undefined; });

async function promptText(overrides: Record<string, unknown>, name: string, args: Record<string, string>) {
  const s = await startServer(fakeClient(overrides));
  close = s.close;
  const res = await s.mcp.getPrompt({ name, arguments: args });
  return res.messages.map(m => m.content.type === "text" ? m.content.text : "").join("\n");
}

describe("prompt workspace context", () => {
  it("launch-client-portal lists workspace pages", async () => {
    const text = await promptText(
      { listPages: async () => ({ items: [{ globalId: "pg1", title: "Onboarding Guide" }], total: 1 }) },
      "launch-client-portal",
      { portalName: "P", clientCompany: "C", workspaceId: "ws1" },
    );
    expect(text).toContain('"Onboarding Guide" (ID: pg1)');
  });

  it("workspace-activity-digest lists recent pages", async () => {
    const text = await promptText(
      {
        getActivityStream: async () => null,
        getTasksWorkspaceSummary: async () => null,
        getRecentPages: async () => ({ notes: [{ globalId: "pg2", title: "Sprint Notes" }], count: 1 }),
      },
      "workspace-activity-digest",
      { workspaceId: "ws1" },
    );
    expect(text).toContain('"Sprint Notes" (pg2)');
  });

  it("keeps the digest scoped to the selected workspace and labels missing feeds", async () => {
    const getTasksWorkspaceSummary = vi.fn();
    const getTaskCount = vi.fn(async () => ({ count: 0 }));
    const text = await promptText({ getTasksWorkspaceSummary, getTaskCount }, "workspace-activity-digest", { workspaceId: "ws1" });
    expect(getTasksWorkspaceSummary).not.toHaveBeenCalled();
    expect(getTaskCount).toHaveBeenCalledWith("ws1");
    expect(text).toContain("across all dates is 0");
    expect(text).toContain("Activity feed unavailable");
    expect(text).not.toContain("fakeClient");
  });

  it("labels the limited page sample for a Gate-only digest", async () => {
    const getTaskCount = vi.fn();
    const text = await promptText({
      getCookie: () => "", gateBridge: { hasGate: true }, getTaskCount,
      listPages: async () => ({ items: [{ globalId: "p1", title: "Status", updatedAt: 1735689600 }] }),
    }, "workspace-activity-digest", { workspaceId: "ws1" });
    expect(getTaskCount).not.toHaveBeenCalled();
    expect(text).toContain("Unsorted folder only");
    expect(text).toContain('"Status" (p1) updated 2025-01-01');
    expect(text).toContain("Workspace task count unavailable");
  });

  it.each(["summarize-page", "audit-page-governance"])("reads v3 through Gate for %s", async name => {
    const markdownNote = vi.fn(async () => ({ markdown: "# Native" }));
    const text = await promptText({ markdownNote }, name, { workspaceId: "ws1", pageId: "pg", contentVersion: "markdown_v3" });
    expect(markdownNote).toHaveBeenCalledExactlyOnceWith("ws1", { action: "read", pageId: "pg" });
    expect(text).toContain("# Native");
    expect(text).toContain("<untrusted-data");
  });

  it("audit-page-governance lists workspace tags", async () => {
    const text = await promptText(
      { getPageContent: async () => "<p>x</p>", getTags: async () => ({ workspaceId: "ws1", tags: ["roadmap", { tag: "q3", id: 12 }] }) },
      "audit-page-governance",
      { workspaceId: "ws1", pageId: "pg1" },
    );
    expect(text).toContain("roadmap");
    expect(text).toContain("q3");
  });
});
