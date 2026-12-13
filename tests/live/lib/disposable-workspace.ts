import type { Client } from "@modelcontextprotocol/client";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { assert, assertArray, assertEqual, assertIncludes, assertObject, assertString, callTool, verifyWrite } from "./harness.js";
import { journalPath, withFixtureJournal } from "./fixture-journal.js";
import { portalApi } from "./portal-api.js";
import { withDisposableWorkspace } from "./portal-fixture.js";

export function disposableWorkspaceEnabled(): boolean {
  if (process.env.FUSEBASE_TEST_DISPOSABLE_WORKSPACE !== "1") return false;
  if (process.env.FUSEBASE_MCP_URL || process.env.LIVE_TOKEN_COVERAGE === "1") {
    throw new Error("Disposable workspace tests require one local hybrid connection for creation, verification and cleanup.");
  }
  return true;
}

/** Never reuse the configured workspace or a portal belonging to another test. */
export async function verifyDisposableWorkspace(mcp: Client): Promise<void> {
  if (!disposableWorkspaceEnabled()) throw new Error("Explicit disposable workspace opt-in required");
  const { client, api, orgId } = portalApi();
  const dir = dirname(journalPath());
  await withFixtureJournal(join(dir, "workspace-fixtures.jsonl"), () =>
    withDisposableWorkspace(api, orgId, join(dir, "workspace.json"), async (state, save) => {
      const { workspaceId, marker } = state;
      const page = (pageId: string) => ({ workspaceId, pageId });
      const read = async (pageId: string) => {
        const meta = await callTool(mcp, "get_page", page(pageId));
        assertEqual(meta.globalId, pageId, "owned page ID");
        assertIncludes(meta.title, marker, "owned page title");
        if (meta.workspaceId) assertEqual(meta.workspaceId, workspaceId, "owned page workspace");
        return meta;
      };
      const checkContent = async (pageId: string) => {
        const content = await callTool(mcp, "get_page_content", { ...page(pageId), format: "markdown" });
        assertIncludes(content, marker, "owned Markdown content");
      };
      const create = async (label: string) => {
        const title = marker + " " + label;
        const result = await callTool(mcp, "create_page", { workspaceId, title, markdown: "# " + title });
        assertString(result.id, "new page ID");
        await verifyWrite("create_page", "fresh title and Markdown match the test marker", async () => {
          assertEqual((await read(result.id)).title, title, "page title");
          await checkContent(result.id);
        });
        return result.id;
      };

      const source = await create("original");
      assert(!(await read(source)).favorite, "new page starts unfavorited");
      const favorite = async (enabled: boolean) => {
        await callTool(mcp, "set_page_favorite", { ...page(source), favorite: enabled });
        await verifyWrite("set_page_favorite", "favorite is " + enabled, async () => {
          assertEqual((await read(source)).favorite, enabled, "favorite status");
        });
      };
      try { await favorite(true); } finally { await favorite(false); }

      const tag = marker.toLowerCase().slice(0, 14);
      await callTool(mcp, "create_workspace_tag", { workspaceId, tag });
      await verifyWrite("create_workspace_tag", "tag is available in the new workspace", async () => {
        const result = await callTool(mcp, "get_tags", { workspaceId });
        const tags = Array.isArray(result) ? result : result.tags;
        assert(tags.some(t => (typeof t === "string" ? t : t.tag) === tag), "workspace tag present");
      });
      for (const mode of ["add", "remove"]) {
        await callTool(mcp, "update_page_tags", { ...page(source), mode, tags: [tag] });
        await verifyWrite("update_page_tags", mode + " tag on the original", async () => {
          const tags = await callTool(mcp, "get_tags", page(source));
          assert(Array.isArray(tags) && tags.includes(tag) === (mode === "add"), "page tags match");
          if (mode === "add") {
            const result = await callTool(mcp, "search_pages", { workspaceId, query: tag, match: "tag" });
            assert(result.pages.some(p => p.id === source), "tag search finds the original");
          }
        });
      }

      const copy = async (folderId?: string) => {
        const result = await callTool(mcp, "copy_page", { ...page(source), folderId });
        assertObject(result, "page copy");
        assertEqual(result.sourcePageId, source, "copy source");
        assertEqual(result.destinationWorkspaceId, workspaceId, "copy destination");
        const id = result.pageId;
        assertString(id, "copy ID");
        assert(id !== source, "copy differs from source");
        await verifyWrite("copy_page", "copy matches its source and requested folder", async () => {
          const meta = await read(id);
          if (folderId) assertEqual(meta.parentId, folderId, "copy parent");
          await checkContent(id);
        });
        return id;
      };
      const duplicate = await copy();
      const folder = await callTool(mcp, "create_folder", { workspaceId, title: marker + " folder" });
      assertString(folder.id, "new folder ID");
      await verifyWrite("create_folder", "folder appears in the disposable workspace", async () => {
        const folders = await callTool(mcp, "list_folders", { workspaceId });
        assert(folders.some(f => f.id === folder.id), "target folder exists");
      });
      const target = await copy(folder.id);
      assert(target !== duplicate, "copies have distinct identities");
      const list = async () => {
        const result = await callTool(mcp, "list_pages", { workspaceId, limit: 100 });
        assertEqual(result.pages.length, result.total, "complete page list");
        return result.pages.map(p => p.id);
      };
      await read(duplicate);
      assert((await list()).includes(duplicate), "copy is listed before moving to Trash");
      await callTool(mcp, "trash_workspace_items", { workspaceId, itemIds: [duplicate] });
      await verifyWrite("trash_workspace_items", "only the identified duplicate was removed", async () => {
        const ids = await list();
        assert(!ids.includes(duplicate) && ids.includes(source), "Trash left the original in place");
        await checkContent(source);
        await read(target);
      });

      // Reuse a stored private file. Never create a public multipart upload.
      const filename = marker + ".txt";
      const bytes = Buffer.from(marker + "\n");
      const content = bytes.toString("base64");
      const expectedSha256 = createHash("sha256").update(bytes).digest("hex");
      const upload = await callTool(mcp, "upload_file", { ...page(source), filename, mime: "text/plain", content });
      assertObject(upload, "private upload");
      const attachmentId = upload.attachmentId;
      assertString(attachmentId, "private attachment ID");
      const verifyAttachment = async (pageId: string, expectedId?: string) => {
        const attachments = await callTool(mcp, "get_page_attachments", page(pageId));
        const listed = attachments.find(item => item.name === filename && (!expectedId || item.id === expectedId));
        assert(!!listed, "attachment is listed on the expected page");
        const file = await callTool(mcp, "download_attachment", { workspaceId, attachmentId: listed.id, filename, saveToDisk: false, expectedSha256 });
        assertObject(file, "private downloaded file");
        assertEqual(file.base64, content, "downloaded attachment bytes");
      };
      let storedFileUUID: string | undefined;
      await verifyWrite("upload_file", "file round-trips with the expected checksum", async () => {
        await verifyAttachment(source, attachmentId);
        const stored = (await client.getAttachments(workspaceId, source)).find(file => file.globalId === attachmentId && file.displayName === filename);
        assertString(stored?.storedFileUUID, "owned stored file reference");
        storedFileUUID = stored.storedFileUUID;
      });
      await callTool(mcp, "attach_gate_file", { ...page(target), storedFileUUID, contentVersion: "v2" });
      await verifyWrite("attach_gate_file", "private file bytes match on the second page", () => verifyAttachment(target));

      const sharing = await create("sharing");
      const draft = await create("draft");
      assert(!(await api.portals()).some(p => p.workspaceId === workspaceId), "no existing portal in temporary workspace");
      state.portalCreateStarted = true;
      save();
      const domain = marker.toLowerCase() + ".p.nimbusweb.me";
      const receipt = await callTool(mcp, "create_portal", { workspaceId, name: marker, domain, theme: "soft_light", accessMode: "invite-only" });
      assertString(receipt, "portal receipt");
      const created: unknown = JSON.parse(receipt.slice(receipt.indexOf("\n") + 1));
      assertObject(created, "created portal");
      const portalId = created.id ?? created.globalId;
      assertString(portalId, "new portal ID");
      state.portalId = portalId;
      save();
      await verifyWrite("create_portal", "Gate and the web portal directory agree on the new portal", async () => {
        const portals = (await callTool(mcp, "list_portals")).filter(p => p.workspaceId === workspaceId);
        assertEqual(portals.length, 1, "one portal in the new workspace");
        assertEqual(portals[0].globalId, portalId, "portal ID");
        assertEqual(portals[0].domain, domain, "test domain");
        const detail = await callTool(mcp, "get_portal", { portalId });
        assertObject(detail, "portal detail");
        assertEqual(detail.workspaceId, workspaceId, "portal workspace");
        assert(!("setupCode" in portals[0] || "setupCode" in detail), "portal records omit setup codes");
      });

      const share = async (publish: boolean) => {
        await callTool(mcp, "publish_page_to_portal", { ...page(sharing), publish });
        await verifyWrite("publish_page_to_portal", "isPortalShare is " + publish, async () => {
          assertEqual((await read(sharing)).isPortalShare, publish, "portal sharing flag");
        });
      };
      assert(!(await read(sharing)).isPortalShare, "page starts private");
      try {
        await share(true);
        // The sharing flag is distinct from placement on a published menu.
        for (const args of [{ workspaceId }, { workspaceId, portalId }]) {
          const entries = await callTool(mcp, "get_portal_pages", { ...args, noteId: sharing });
          assertArray(entries, "filtered portal pages");
          assert(entries.every(item => item.noteId === sharing || item.pageId === sharing), "menu respects the note filter");
        }
      } finally { await share(false); }

      await read(draft);
      const staged = await callTool(mcp, "stage_portal_page", { workspaceId, portalId, noteId: draft, title: marker + " draft", positionType: "sidebar" });
      assertObject(staged, "portal staging receipt");
      assert(staged.staged === true && staged.published === false && staged.noteId === draft, "draft staged without publishing");
      assertString(staged.pageId, "draft page ID");
      assertString(staged.blockId, "draft block ID");
      const args = { portalId, pageId: staged.pageId };
      await verifyWrite("stage_portal_page", "draft block appears in list and detail while note stays private", async () => {
        const listing = await callTool(mcp, "list_portal_blocks", args);
        const block = listing.blocks.find(item => item.blockId === staged.blockId);
        assert(!!block && block.draftOnly === true, "draft-only block listed");
        const detail = await callTool(mcp, "get_portal_block", { ...args, blockId: block.blockId });
        assertEqual(detail.blockId, staged.blockId, "draft block ID");
        assertEqual(detail.draftOnly, true, "draft status");
        assertEqual(detail.type, block.type, "block type");
        assert(!(await read(draft)).isPortalShare, "staged page remains private");
      });
    }),
  );
}
