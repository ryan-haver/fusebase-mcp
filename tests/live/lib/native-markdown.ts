import type { Client } from "@modelcontextprotocol/client";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { FusebaseClient } from "../../../src/client.js";
import { pageContentHash } from "../../../src/content-hash.js";
import { journalPath, readJournal, recordFixtureEvent, withFixtureJournal } from "./fixture-journal.js";
import { assert, assertEqual, assertObject, assertString, callTool, ToolError, verifyWrite } from "./harness.js";
import { verifyOperationCatalog } from "./operation-catalog.js";
import { withDisposableWorkspace, type PortalFixtureApi } from "./portal-fixture.js";
import { privateAttachment } from "./private-attachment.js";
import { resourceText } from "./protocol-contract.js";

const version = "markdown_v3";
const revision = z.int().nonnegative();
const textBlock = z.object({ type: z.literal("text"), text: z.string() });
const nativeBody = z.tuple([textBlock, textBlock]);
const receipt = z.object({
  id: z.string().trim().min(1), workspaceId: z.string().min(1), contentWritten: z.literal(true),
  contentVersion: z.literal(version), revision,
});
type Admin = { orgId: string; api: PortalFixtureApi; client: Pick<FusebaseClient, "getAttachments"> };

export function nativeMarkdownOptions(env: NodeJS.ProcessEnv) {
  if (env.FUSEBASE_TEST_NATIVE_MARKDOWN !== "1") throw new Error("Native Markdown requires FUSEBASE_TEST_NATIVE_MARKDOWN=1");
  if (env.FUSEBASE_MCP_URL || env.LIVE_TOKEN_COVERAGE === "1") {
    throw new Error("Native Markdown requires one local hybrid connection without token comparison");
  }
  return { attachment: env.FUSEBASE_TEST_MARKDOWN_ATTACHMENT === "1" };
}

/** The disposable workspace is created only after verifying both routes and the live operation catalog. */
export async function verifyNativeMarkdown(mcp: Client, { api, orgId, client }: Admin, { attachment }: ReturnType<typeof nativeMarkdownOptions>) {
  const health = await callTool(mcp, "check_session_health");
  assert(health.authMode === "HYBRID" && health.routes?.web?.state === "connected", "a connected web session is required for cleanup");
  assert(health.gateConnected && !health.tenantMismatch && health.gateOrgId === orgId, "Gate and the configured organization must match");
  assert(health.markdownV3Permissions?.read && health.markdownV3Permissions.write, "missing notes.markdown.read or notes.markdown.write");
  await verifyOperationCatalog(mcp, "gate", [
    "getWorkspaceMarkdownNote", "createWorkspaceMarkdownNote", "appendWorkspaceMarkdownNoteContent", "updateWorkspaceMarkdownNoteContent",
    ...(attachment ? ["addWorkspaceMarkdownNoteAttachment"] : []),
  ]);

  const dir = dirname(journalPath());
  const workspaceJournal = join(dir, "markdown-workspace.json");
  await withFixtureJournal(join(dir, "markdown-fixtures.jsonl"), () =>
    withDisposableWorkspace(api, orgId, workspaceJournal, async ({ workspaceId, marker }) => {
      const initial = "# " + marker + "\n\nFirst draft 📄";
      const created = receipt.parse(await callTool(mcp, "create_page", { workspaceId, title: marker, markdown: initial, contentVersion: version }));
      assertEqual(created.workspaceId, workspaceId, "native page workspace");
      const page = { workspaceId, pageId: created.id, contentVersion: version };
      const uri = `fusebase://workspaces/${encodeURIComponent(workspaceId)}/pages/${encodeURIComponent(page.pageId)}/markdown-v3`;
      const read = async (expectedRevision: number) => {
        const text = await callTool(mcp, "get_page_content", { ...page, format: "markdown" });
        assertString(text, "native page text");
        // The text-only harness omits the second block. Verify what an SDK editor uses for its next write.
        const result = await mcp.callTool({ name: "get_page_content", arguments: page });
        const metadata = result.structuredContent;
        assertObject(metadata, "structured native page metadata");
        assert(!result.isError && metadata.contentVersion === version && metadata.format === "markdown" &&
          metadata.revision === expectedRevision && metadata.contentHash === pageContentHash(text), "fresh native revision and source hash");
        const [body, details] = nativeBody.parse(result.content);
        assert(body.text === text && revision.parse(JSON.parse(details.text).revision) === expectedRevision,
          "text clients receive the same draft and revision");
        const resource = await mcp.readResource({ uri });
        const entry = resource.contents[0];
        assert(entry?.uri === uri && entry.mimeType === "text/markdown", "native resource identity");
        assertEqual(entry._meta?.revision, expectedRevision, "native resource revision");
        assert(resourceText(resource, uri) === text, "native resource and tool text agree");
        return text;
      };
      await verifyWrite("create_page", "native source and revision match the new page", async () => {
        assert((await read(created.revision)).trim() === initial, "native draft matches the unique marker");
      });
      const append = "Second draft " + marker;
      const appended = receipt.parse(await callTool(mcp, "append_page_content", {
        ...page, revision: created.revision, markdown: "\n\n" + append,
      }));
      const advance = (result: z.infer<typeof receipt>, previous: number) => {
        assert(result.id === page.pageId && result.workspaceId === workspaceId, "native edit receipt matches the owned page");
        assert(result.revision > previous, "native edit advanced the revision");
      };
      advance(appended, created.revision);
      let current = "";
      await verifyWrite("append_page_content", "the draft and the addition appear once, in order", async () => {
        current = await read(appended.revision);
        assert(current.startsWith(initial) && current.slice(initial.length).trim() === append, "native append preserved the draft");
      });

      // The opt-in stage authorizes only these two synthetic drafts on the page we just verified.
      const preview = async (markdown: string, revision: number) => {
        const args = { ...page, revision, replace: true, markdown };
        const result = await mcp.callTool({ name: "update_page_content", arguments: args });
        const plan = result.structuredContent;
        assertObject(plan, "structured native replacement preview");
        assert(!result.isError && plan.confirmationRequired === true && plan.contentWritten === false &&
          plan.id === page.pageId && plan.workspaceId === workspaceId && plan.revision === revision &&
          plan.contentVersion === version, "replacement preview identifies only the owned page and revision");
        const proposed = z.object({
          action: z.literal("replace"), contentHash: z.literal(pageContentHash(markdown)),
          bytes: z.literal(Buffer.byteLength(markdown)), clearsContent: z.literal(false),
        });
        assert(proposed.safeParse(plan.preview).success, "replacement preview matches the authorized draft");
        return args;
      };
      // Catch only the expected conflict. A timeout or an unrelated denial stays uncertain.
      const stale = await preview("Stale " + marker, created.revision);
      const before = readJournal().length;
      try {
        await callTool(mcp, "update_page_content", { ...stale, confirm: true });
        throw new Error("Gate accepted a stale Markdown replacement");
      } catch (error) {
        if (!(error instanceof ToolError && error.tool === "update_page_content" && /Markdown revision conflict\b/.test(error.detail))) throw error;
      }
      assert(await read(appended.revision) === current, "the stale edit changed neither the text nor the revision");
      const changes = readJournal().slice(before);
      const [start, failure] = changes;
      assert(changes.length === 2 && start.event === "started" && failure.event === "uncertain" &&
        start.attempt === failure.attempt && start.tool === "update_page_content" && failure.tool === start.tool &&
        start.ids?.pageId === page.pageId && start.workspaceId === workspaceId && start.orgId === orgId,
        "exact rejected revision attempt identified");
      recordFixtureEvent({ ...start, event: "reconciled", at: new Date().toISOString() });

      const final = "# " + marker + "\n\nReconciled draft";
      const approved = await preview(final, appended.revision);
      assert(await read(appended.revision) === current, "preview left the native draft unchanged");
      const replaced = receipt.parse(await callTool(mcp, "update_page_content", { ...approved, confirm: true }));
      advance(replaced, appended.revision);
      await verifyWrite("update_page_content", "only the replacement remains at the new revision", async () => {
        assert((await read(replaced.revision)).trim() === final, "native replacement matches");
      });

      if (!attachment) return;
      const title = marker + " attachment source";
      const source = await callTool(mcp, "create_page", { workspaceId, title, contentVersion: "v2" });
      assertString(source.id, "private source ID");
      assert(source.id !== page.pageId, "separate attachment source");
      await verifyWrite("create_page", "fresh source ID and title match", async () => {
        const meta = await callTool(mcp, "get_page", { workspaceId, pageId: source.id });
        assert(meta.globalId === source.id && meta.title === title && (!meta.workspaceId || meta.workspaceId === workspaceId), "owned source");
      });
      const file = await privateAttachment(mcp, client, workspaceId, source.id, marker);
      const saved = await callTool(mcp, "attach_gate_file", { ...page, storedFileUUID: file.storedFileUUID, alt: marker });
      assertObject(saved, "native attachment receipt");
      assert(saved.success && saved.pageId === page.pageId && saved.workspaceId === workspaceId && saved.contentVersion === version &&
        saved.storedFileUUID === file.storedFileUUID && saved.size === file.size, "native receipt matches the private file and page");
      const next = revision.parse(saved.revision);
      assert(next > replaced.revision, "attachment advanced the revision");
      const { attachmentId, markdown } = saved;
      assertString(attachmentId, "native attachment ID");
      assertString(markdown, "native file reference");
      await verifyWrite("attach_gate_file", "the new revision links the file with matching bytes", async () => {
        const text = await read(next);
        assert(text.startsWith(final) && text.slice(final.length).includes(markdown), "the draft is followed by the new file reference");
        await file.verifyAttachment(page.pageId, attachmentId);
      });
    }),
  );
  const record = z.object({ orgId: z.literal(orgId), complete: z.literal(true), workspaceId: z.string().min(1) })
    .parse(JSON.parse(readFileSync(workspaceJournal, "utf8")));
  assert(!(await api.workspaces()).some(s => s.id === record.workspaceId), "owned workspace remains absent after cleanup");
}
