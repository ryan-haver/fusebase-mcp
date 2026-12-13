import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FOCUSED, LIVE } from "../../scripts/lib/test-stages.js";
import { ownedFixtures, readJournal } from "../live/lib/fixture-journal.js";
import { writes } from "../live/lib/harness.js";
import { nativeMarkdownOptions, verifyNativeMarkdown } from "../live/lib/native-markdown.js";
import type { PortalFixtureApi } from "../live/lib/portal-fixture.js";
import { fakeClient, startServer } from "./helpers/server.js";

vi.mock("../../src/config.js", async original => ({
  ...await original<typeof import("../../src/config.js")>(), loadEnvironment: async () => {},
}));

const sessions: Awaited<ReturnType<typeof startServer>>[] = [];
const temporary: string[] = [];
afterEach(async () => {
  for (const s of sessions.splice(0)) await s.close();
  vi.unstubAllEnvs();
  writes.length = 0;
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Fault = "grants" | "unknown" | "web" | "tenant" | "catalog" | "noFile" | "denied" | "lost" | "accepted" | "changed" | "wrongId";
async function fixture(fault?: Fault) {
  const dir = mkdtempSync(join(tmpdir(), "fusebase-md-test-"));
  temporary.push(dir);
  const orgId = "unit-org", workspaceId = "owned";
  const fixtures = join(dir, "markdown-fixtures.jsonl");
  const journal = join(dir, "markdown-workspace.json");
  vi.stubEnv("LIVE_FIXTURE_JOURNAL", join(dir, "fixtures.jsonl"));
  vi.stubEnv("FUSEBASE_ORG_ID", orgId);
  vi.stubEnv("FUSEBASE_COOKIE", "synthetic");
  const spaces: Array<{ id: string; title: string }> = [{ id: "other", title: "Unrelated" }];
  const api: PortalFixtureApi = {
    workspaces: async () => spaces, workspace: async id => spaces.find(s => s.id === id),
    createWorkspace: vi.fn(async title => { spaces.push({ id: workspaceId, title }); return workspaceId; }),
    deleteWorkspace: vi.fn(async id => { expect(id).toBe(workspaceId); spaces.splice(1); }),
    portals: async () => [], createPortal: vi.fn(), deletePortal: vi.fn(), clients: vi.fn(), linkCount: vi.fn(),
    users: vi.fn(), pending: vi.fn(), invite: vi.fn(), magicLink: vi.fn(), revokeLinks: vi.fn(), removeMember: vi.fn(),
  };
  const ops = ["getWorkspaceMarkdownNote", "createWorkspaceMarkdownNote", "appendWorkspaceMarkdownNoteContent", "updateWorkspaceMarkdownNoteContent", "addWorkspaceMarkdownNoteAttachment"];
  let markdown = "", title = "", source = "", revision = 0, data = Buffer.alloc(0), filename = "";
  const history: string[] = [];
  const attachment = (id: string) => ({
    globalId: id, displayName: filename, storedFileUUID: "private-id", type: "file", mime: "text/plain", size: data.length, inList: true,
  });
  const gateBridge = {
    isConfigured: true, hasGate: true, hasDashboards: false,
    whoami: async () => ({ auth: { org: { id: fault === "tenant" ? "other" : orgId }, permissions: fault === "unknown"
      ? undefined : ["notes.markdown.read", fault === "grants" ? "notes.write" : "notes.markdown.write"] } }),
    toolsList: async () => ops.filter((_, i) => !(fault === "catalog" && i === 3 || fault === "noFile" && i === 4)).map(name => ({ name })),
    toolCall: vi.fn(async (op: string, args: { body: unknown; noteId: string; workspaceId: string }) => {
      expect(op).toBe(ops[4]);
      expect(args).toEqual({ orgId, workspaceId, noteId: "native", body: { storedFileUUID: "private-id", alt: title } });
      const link = "[marker](https://unit.invalid/file)";
      markdown += "\n\n" + link;
      return { note: { globalId: "native", revision: ++revision }, markdown: link, url: "https://unit.invalid/file", attachment: attachment("target") };
    }),
  };
  const client = fakeClient({
    gateBridge, listWebWorkspaces: async () => { if (fault === "web") throw new Error("offline"); return spaces; },
    markdownNote: async (space: string, op: { action: string; title?: string; markdown?: string; revision?: number; pageId?: string; confirm?: boolean }) => {
      expect(space).toBe(workspaceId);
      expect(op.confirm).toBe(op.action === "replace" ? true : undefined);
      if (op.action !== "create") expect(op.pageId).toBe("native");
      if (op.action !== "read") {
        history.push(op.action);
        if (op.action === "create") title = op.title!;
        else if (op.revision !== revision && fault !== "accepted") {
          if (fault === "denied") throw new Error("Permission denied");
          if (fault === "lost") throw new Error("Reply lost");
          if (fault === "changed") markdown = "concurrent edit";
          throw new Error("Markdown revision conflict. Read the page again.");
        }
        markdown = op.action === "append" ? markdown + op.markdown : op.markdown!;
        revision++;
      }
      const globalId = fault === "wrongId" && op.action === "append" ? "other" : "native";
      return { title, globalId, workspaceId, revision, markdown };
    },
    createPage: async (_ws: string, name: string) => { source = name; return { globalId: "source", title: name, workspaceId }; },
    getPage: async () => ({ title: source, globalId: "source", workspaceId }),
    uploadFile: vi.fn(async (space: string, page: string, bytes: Buffer, name: string, mime: string) => {
      expect([space, page, bytes.toString()]).toEqual([workspaceId, "source", title + "\n"]);
      filename = name;
      data = Buffer.from(bytes);
      return { attachmentId: "private", displayName: name, mime, src: "private" };
    }),
    getAttachments: async (_ws: string, page: string) => [attachment(page === "source" ? "private" : "target")],
    downloadAttachment: async () => ({
      base64: data.toString("base64"), mime: "text/plain", size: data.length, sha256: createHash("sha256").update(data).digest("hex"),
    }),
  });
  const session = await startServer(client, { tier: "all" });
  sessions.push(session);
  const run = (attachment = false) => verifyNativeMarkdown(session.mcp, { api, orgId, client }, { attachment });
  return { api, history, client, gateBridge, run, fixtures, journal, spaces };
}

describe("focused native Markdown verification", () => {
  it("requires explicit local opt-in and stays outside standard pushes", () => {
    expect(LIVE.some(stage => stage.name === "Native Markdown")).toBe(false);
    expect(FOCUSED.filter(stage => stage.name === "Native Markdown")).toHaveLength(1);
    const enabled = { FUSEBASE_TEST_NATIVE_MARKDOWN: "1" };
    expect(() => nativeMarkdownOptions({})).toThrow("requires");
    expect(() => nativeMarkdownOptions({ FUSEBASE_TEST_MARKDOWN_ATTACHMENT: "1" })).toThrow("requires");
    expect(() => nativeMarkdownOptions({ ...enabled, FUSEBASE_MCP_URL: "https://unit.invalid" })).toThrow("local");
    expect(() => nativeMarkdownOptions({ ...enabled, LIVE_TOKEN_COVERAGE: "1" })).toThrow("comparison");
    expect(nativeMarkdownOptions(enabled)).toEqual({ attachment: false });
    expect(nativeMarkdownOptions({ ...enabled, FUSEBASE_TEST_MARKDOWN_ATTACHMENT: "1" })).toEqual({ attachment: true });
  });

  it.each(["grants", "unknown", "web", "tenant", "catalog", "noFile"] as const)("stops before setup on %s", async fault => {
    const f = await fixture(fault);
    await expect(f.run(true)).rejects.toThrow(/missing|connected|must match/);
    expect(f.api.createWorkspace).not.toHaveBeenCalled();
    expect(f.gateBridge.toolCall).not.toHaveBeenCalled();
    expect(existsSync(f.journal)).toBe(false);
    expect(existsSync(f.fixtures)).toBe(false);
  });

  it.each([false, true])("verifies each write, reconciles only the stale edit, cleans up with attachment=%s", async attachment => {
    const f = await fixture(attachment ? undefined : "noFile");
    await f.run(attachment);
    expect(f.history).toEqual(["create", "append", "replace", "replace"]);
    expect(f.client.uploadFile).toHaveBeenCalledTimes(Number(attachment));
    expect(f.gateBridge.toolCall).toHaveBeenCalledTimes(Number(attachment));
    expect(writes.map(w => w.tool)).toEqual(["create_page", "append_page_content", "update_page_content",
      ...(attachment ? ["create_page", "upload_file", "attach_gate_file"] : [])]);
    expect(writes.every(w => w.proof?.includes("read:"))).toBe(true);
    const events = readJournal(f.fixtures);
    expect(events.filter(e => e.event === "reconciled")).toHaveLength(1);
    expect(ownedFixtures(events, "owned", "unit-org").map(f => f.id)).toEqual(attachment ? ["native", "source"] : ["native"]);
    expect(JSON.parse(readFileSync(f.journal, "utf8")).complete).toBe(true);
    expect(f.spaces).toEqual([{ id: "other", title: "Unrelated" }]);
    expect(f.api.createPortal).not.toHaveBeenCalled();
    expect(f.api.invite).not.toHaveBeenCalled();
  });

  it.each(["denied", "lost", "accepted", "changed", "wrongId"] as const)("fails without replay and cleans up on %s", async fault => {
    const f = await fixture(fault);
    await expect(f.run(true)).rejects.toThrow(/denied|lost|accepted a stale|changed neither|edit receipt/);
    expect(f.history.filter(name => name === "replace")).toHaveLength(fault === "wrongId" ? 0 : 1);
    expect(readJournal(f.fixtures).some(e => e.event === "reconciled")).toBe(false);
    expect(f.client.uploadFile).not.toHaveBeenCalled();
    expect(f.api.deleteWorkspace).toHaveBeenCalledExactlyOnceWith("owned");
    expect(JSON.parse(readFileSync(f.journal, "utf8")).complete).toBe(true);
  });
});
