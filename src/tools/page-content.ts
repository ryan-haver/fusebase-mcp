import { textWindow, type TextWindow } from "./text-window.js";
import { z } from "zod";
import type { FusebaseClient } from "../client.js";
import { pageContentHash } from "../content-hash.js";
import { isoSeconds } from "../gate-notes.js";
import { htmlToMarkdown, jsonResult } from "./helpers.js";

export const contentVersionField = z.enum(["v2", "markdown_v3"]).default("v2")
  .describe("Use markdown_v3 for a native Gate Markdown note. Classic pages use v2.");
export const revisionField = z.number().int().nonnegative().optional()
  .describe("Last read Markdown v3 revision, required for replacement and optional for append.");

type PageFormat = "html" | "markdown";
export function formatContent(document: { format: PageFormat; text: string }, format: PageFormat): string {
  if (document.format === format) return document.text;
  if (format === "markdown") return htmlToMarkdown(document.text);
  // Gate returns Markdown source, including raw HTML examples. Serve it literally in an HTML document.
  const escaped = document.text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  return `<pre class="fusebase-markdown-content">${escaped}</pre>`;
}

export async function readContent(client: FusebaseClient, args: TextWindow & {
  workspaceId: string; pageId: string; contentVersion: "v2" | "markdown_v3"; format?: PageFormat;
}) {
  const { workspaceId, pageId, contentVersion } = args;
  const v3 = contentVersion === "markdown_v3";
  const format = args.format ?? (v3 ? "markdown" : "html");
  const note = v3 ? await client.markdownNote(workspaceId, { action: "read", pageId }) : undefined;
  const document = note ? { text: note.markdown, format: "markdown" as const } : await client.readPageDocument(workspaceId, pageId);
  const rendered = formatContent(document, format);
  return textWindow(rendered, args, { format, contentVersion, ...(note ? { revision: note.revision } : {}) });
}

export async function writeMarkdown(getClient: () => FusebaseClient | Promise<FusebaseClient>, workspaceId: string, op: {
  pageId: string; markdown?: string; blocks?: unknown[]; revision?: number; replace: boolean; allowEmpty?: boolean; confirm?: boolean;
}) {
  if (op.blocks !== undefined || op.markdown === undefined) throw new Error("Markdown v3 accepts only the markdown field. Omit blocks.");
  if (!op.markdown.trim() && !(op.replace && op.allowEmpty)) {
    throw new Error("Empty Markdown is only valid for an intentional replacement with allowEmpty=true.");
  }
  if (op.replace && op.revision === undefined) throw new Error("Replacing Markdown v3 requires the revision from get_page_content with contentVersion='markdown_v3'.");
  if (op.replace && op.confirm !== true) {
    return jsonResult({
      id: op.pageId, workspaceId, contentVersion: "markdown_v3", revision: op.revision,
      contentWritten: false, confirmationRequired: true,
      preview: {
        action: "replace", bytes: Buffer.byteLength(op.markdown), contentHash: pageContentHash(op.markdown),
        clearsContent: !op.markdown.trim(),
      },
      message: "Local preview only. This replaces the entire page. Show the target, revision and proposed changes to the user. Only after explicit approval, repeat the same request with confirm: true.",
    });
  }
  const client = await getClient();
  const note = await client.markdownNote(workspaceId, op.replace
    ? { action: "replace", pageId: op.pageId, markdown: op.markdown, revision: op.revision!, confirm: true }
    : { action: "append", pageId: op.pageId, markdown: op.markdown, revision: op.revision });
  return markdownReceipt(workspaceId, note);
}

export function markdownReceipt(workspaceId: string, note: Awaited<ReturnType<FusebaseClient["markdownNote"]>>) {
  return jsonResult({
    id: note.globalId, workspaceId, parentId: note.parentId ?? "default", title: note.title ?? "",
    contentVersion: "markdown_v3", revision: note.revision, contentWritten: true,
    createdAt: isoSeconds(note.createdAt), updatedAt: isoSeconds(note.updatedAt),
  });
}
