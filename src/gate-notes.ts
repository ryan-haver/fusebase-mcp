/** The Notes service uses opaque ids, Unix seconds, and different paging for each operation. */
import { z } from "zod";
import { checkPageEntries } from "./page-listing.js";
import { gateList, gatePayload, toGateNote, type FusebaseGateBridge, type GateNoteSummary } from "./gate-bridge.js";
import type { FusebaseFolder } from "./types.js";
import { publicErrorMessage } from "./error-redaction.js";

type Bridge = Pick<FusebaseGateBridge, "toolCall">;

/** A create may have committed even when the response is incomplete. Never send initial content to an unverified target. */
export function createdPageId(page: { globalId?: unknown; workspaceId?: unknown } | undefined, workspaceId: string) {
  if (!page || typeof page.globalId !== "string" || !page.globalId.trim() ||
      (page.workspaceId && workspaceId !== "default" && page.workspaceId !== workspaceId)) {
    throw new Error("Page creation returned a missing ID or unexpected workspace. No initial content was sent. Inspect list_pages before retrying.");
  }
  return page.globalId;
}

export function verifyNoteWorkspace(result: unknown, workspaceId: string, kind: "note" | "folder" = "note") {
  const payload = gatePayload(result);
  const item = payload[kind];
  const supplied = [payload.workspaceId, item && typeof item === "object" && "workspaceId" in item ? item.workspaceId : undefined]
    .filter(id => id != null);
  if (supplied.some(id => typeof id !== "string" || !id.trim() || (workspaceId !== "default" && id !== workspaceId) || id !== supplied[0])) {
    throw new Error("Gate returned an unexpected workspace ID. Inspect the destination before retrying.");
  }
}

/** Only advertise a known content route when the upstream response explicitly supplies one. */
export function pageVersion(value: unknown): { contentVersion?: "v2" | "markdown_v3" } {
  return value === "v2" || value === "markdown_v3" ? { contentVersion: value } : {};
}

const note = z.object({
  contentVersion: z.enum(["markdown_v3", "v2"]).optional().catch(undefined),
  workspaceId: z.string().trim().min(1).optional(),
  globalId: z.string().trim().min(1),
  title: z.string().nullish(),
  parentId: z.string().nullish(),
  createdAt: z.number().optional(),
  updatedAt: z.number().optional(),
  authorUserId: z.number().optional(),
  lastEditorUserId: z.number().nullish(),
});
const searchHit = note.extend({
  workspaceId: z.string().trim().min(1),
  contentVersion: z.enum(["markdown_v3", "v2"]),
  snippet: z.string().nullish(),
});
const folderFile = note.pick({ globalId: true, workspaceId: true, parentId: true, createdAt: true, updatedAt: true }).extend({
  title: z.string(),
  mimeType: z.string().nullish(),
  size: z.number().nonnegative().nullish(),
});

export function isoSeconds(seconds?: number): string | null {
  if (!seconds) return null;
  const date = new Date(seconds * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function parseList<T>(res: unknown, operation: string, key: string, schema: z.ZodType<T>): T[] {
  const parsed = z.array(schema).safeParse(gateList(res, key, operation));
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path.join(".") || key;
    throw new Error(`Gate ${operation} returned an invalid ${key} entry at ${field}. Results may be incomplete.`);
  }
  return parsed.data;
}

export function checkedGateNotes(result: unknown, workspaceId: string, folderId: string) {
  verifyNoteWorkspace(result, workspaceId);
  const entries = parseList(result, "listWorkspaceNotes", "notes", note);
  checkPageEntries(entries, workspaceId);
  if (entries.some(entry => entry.parentId && entry.parentId !== folderId)) {
    throw new Error("Gate returned a note from another folder. Refresh the folder listing before proceeding.");
  }
  return entries;
}

/** Finish all pages before updating the cache. Older Gate versions omitted the last cursor. */
export async function collectGateFolders(bridge: Bridge, workspaceId: string): Promise<GateNoteSummary[]> {
  const folders = new Map<string, GateNoteSummary>();
  const seen = new Set<string>();
  let folderCursor: string | undefined;
  for (let page = 0; page < 1000; page++) {
    const result: unknown = await bridge.toolCall("listWorkspaceNoteFolders", {
      workspaceId, ...(folderCursor ? { folderCursor } : {}),
    });
    for (const raw of gateList(result, "folders", "listWorkspaceNoteFolders")) {
      const folder = toGateNote(raw);
      if (!folder) throw new Error("Gate listWorkspaceNoteFolders returned a folder with no id.");
      folders.set(folder.globalId, folder);
    }
    const next = gatePayload(result).nextCursor;
    if (next == null) return [...folders.values()];
    if (typeof next !== "string" || !next || seen.has(next)) {
      throw new Error("Gate listWorkspaceNoteFolders returned an invalid or repeated cursor. Could not list all folders.");
    }
    seen.add(next);
    folderCursor = next;
  }
  throw new Error("Gate folder listing exceeded 1,000 pages. Could not list all folders.");
}

interface FolderNode {
  id: string;
  parentId: string;
  name: string;
  icon: string;
  hasChildren: boolean;
  children: FolderNode[];
}

/** The web menu is nested, while Gate returns a flat, paged list in arbitrary parent order. */
export function folderTree(folders: FusebaseFolder[]): FolderNode[] {
  const nodes = new Map<string, FolderNode>();
  const visit = (items: FusebaseFolder[], parent = "") => {
    for (const f of items) {
      const id = f.id.replace(/^notesFolder#/, "");
      if (nodes.has(id)) continue;
      const parentId = f.parentId?.replace(/^notesFolder#/, "") || parent;
      nodes.set(id, { id, name: f.name, parentId, icon: f.icon, hasChildren: f.hasChildren, children: [] });
      if (f.children?.length) visit(f.children, id);
    }
  };
  visit(folders);
  const roots: FolderNode[] = [];
  for (const item of nodes.values()) {
    const parent = nodes.get(item.parentId);
    // Inaccessible parents are valid in a permission-filtered listing.
    if (!parent || item.id === "default") roots.push(item);
    else {
      parent.children.push(item);
      parent.hasChildren = true;
    }
  }
  const pending = [...roots];
  let visited = 0;
  while (pending.length) {
    const node = pending.pop()!;
    visited++;
    for (const child of node.children) pending.push(child);
  }
  if (visited !== nodes.size) throw new Error("Folder hierarchy contains a parent cycle. Could not build a complete tree.");
  return roots;
}

export interface PageSearch {
  query: string;
  match?: "text" | "tag" | "title";
  folderId?: string;
  limit: number;
  offset: number;
}

export async function searchGatePages(bridge: Bridge, workspaceId: string, options: PageSearch) {
  const { query, match, folderId, limit, offset } = options;
  const byTag = match === "tag";
  if (byTag && folderId) throw new Error("Tag search covers the entire workspace. Omit folderId.");
  if (byTag && query.length > 128) throw new Error("Workspace tag names must be at most 128 characters.");
  if (!byTag && offset !== 0) throw new Error("Full-text search returns the highest-ranked matches. Refine query or increase limit up to 100 instead of using offset.");
  const op = byTag ? "listWorkspaceNotesByTag" : "searchWorkspaceNotes";
  const result: unknown = await bridge.toolCall(op, {
    workspaceId, ...(byTag ? { tag: query } : { query, limit, ...(folderId ? { parentId: folderId } : {}) }),
  });
  const list: (z.infer<typeof note> | z.infer<typeof searchHit>)[] =
    byTag ? parseList(result, op, "notes", note) : parseList(result, op, "notes", searchHit);
  checkPageEntries(list, workspaceId);
  const pages = list.slice(offset, offset + limit).map((hit) => ({
    id: hit.globalId,
    workspaceId: hit.workspaceId ?? workspaceId,
    title: hit.title ?? "",
    parentId: hit.parentId ?? "default",
    createdAt: isoSeconds(hit.createdAt),
    updatedAt: isoSeconds(hit.updatedAt),
    ...pageVersion(hit.contentVersion),
    ...(!byTag && { snippet: "snippet" in hit ? hit.snippet ?? null : null }),
  }));
  return {
    match: byTag ? "tag" : "text",
    ...(byTag ? { total: list.length, nextOffset: offset + limit < list.length ? offset + limit : null } : { limitReached: list.length >= limit }),
    pages,
  };
}

export async function listGateFiles(bridge: Bridge, workspaceId: string, parentId: string, offset: number, limit: number) {
  const result: unknown = await bridge.toolCall("listWorkspaceFiles", { workspaceId, parentId });
  verifyNoteWorkspace(result, workspaceId);
  const files = parseList(result, "listWorkspaceFiles", "files", folderFile);
  checkPageEntries(files, workspaceId);
  if (files.some(file => file.parentId && file.parentId !== parentId)) {
    throw new Error("Gate returned a file from another folder. Refresh the folder listing before proceeding.");
  }
  return {
    workspaceId, parentId, total: files.length,
    nextOffset: offset + limit < files.length ? offset + limit : null,
    files: files.slice(offset, offset + limit).map((file) => ({
      id: file.globalId, filename: file.title, mimeType: file.mimeType ?? null, size: file.size ?? null,
      createdAt: isoSeconds(file.createdAt), updatedAt: isoSeconds(file.updatedAt),
    })),
  };
}

export async function listGateTags(bridge: Bridge, workspaceId: string) {
  const res: unknown = await bridge.toolCall("listWorkspaceTags", { workspaceId });
  return { workspaceId, tags: parseList(res, "listWorkspaceTags", "tags", z.string()) };
}

export type TransferOptions = { targetWorkspaceId?: string; folderId?: string; previewVersion?: string };

/** A move or copy can return a new id. Do not infer that id from a title search. */
export async function transferNote(
  bridge: Bridge | undefined, orgId: string, action: "move" | "copy",
  workspaceId: string, noteId: string, options: TransferOptions,
) {
  if (!bridge) throw new Error("This transfer requires a Gate token.");
  const target = options.targetWorkspaceId || workspaceId;
  const crossWorkspace = target !== workspaceId;
  const folder = options.folderId && options.folderId !== "root" ? options.folderId : "default";
  if (crossWorkspace && folder !== "default") {
    throw new Error("Gate transfers across workspaces always go to Unsorted. Omit folderId and move the returned pageId into its final folder separately.");
  }
  const duplicate = action === "copy" && !crossWorkspace && !options.folderId;
  const op = action === "move" ? "moveWorkspaceNote" : duplicate ? "duplicateWorkspaceNote" : "copyWorkspaceNote";
  const body = {
    ...(crossWorkspace ? { targetWorkspaceId: target } : { targetFolderId: folder }),
    ...(action === "move" && options.previewVersion ? { previewVersion: options.previewVersion } : {}),
  };
  const result = gatePayload(await bridge.toolCall(op, {
    orgId, workspaceId, noteId, ...(!duplicate ? { body } : {}),
  }, "gate", { applyDefaults: false }));
  const response = note.safeParse(result.note);
  if (!response.success || (!duplicate && (!result.workspaceId || (target !== "default" && result.workspaceId !== target))) ||
    (response.data.globalId === noteId && (action === "copy" || crossWorkspace)) ||
    (!duplicate && response.data.parentId && response.data.parentId !== folder)) {
    throw new Error(`Cannot verify the destination returned by ${op}. Inspect the destination before retrying this operation.`);
  }
  return {
    pageId: response.data.globalId, previousPageId: noteId, idChanged: response.data.globalId !== noteId,
    destinationWorkspaceId: typeof result.workspaceId === "string" ? result.workspaceId : target,
    destinationFolderId: response.data.parentId ?? (duplicate ? null : folder),
  };
}

export async function trashItems(bridge: Bridge | undefined, orgId: string, workspaceId: string, itemIds: string[]) {
  if (!bridge) throw new Error("Recoverable trash requires a Gate token.");
  if (!itemIds.length || itemIds.length > 100 || new Set(itemIds).size !== itemIds.length || itemIds.some(id => !id.trim())) {
    throw new Error("Provide 1 to 100 unique page or folder IDs.");
  }
  const result = gatePayload(await bridge.toolCall("trashWorkspaceItems", {
    orgId, workspaceId, body: { itemIds },
  }, "gate", { applyDefaults: false }));
  const returned = result.itemIds;
  if (!Array.isArray(returned) || returned.length !== itemIds.length || itemIds.some(id => !returned.includes(id))) {
    throw new Error("Trash response did not confirm every requested ID. Re-read the affected items before retrying.");
  }
  return { workspaceId, itemIds, permanent: false };
}

/** Gate exposes individual tag changes, but no complete list of tags for one page. */
export async function changeGateTag(bridge: Bridge, orgId: string, workspaceId: string, noteId: string, mode: "add" | "remove", tag: string) {
  const operation = mode === "add" ? "addWorkspaceNoteTag" : "removeWorkspaceNoteTag";
  const result = await bridge.toolCall(operation, {
    orgId, workspaceId, noteId, ...(mode === "add" ? { body: { tag } } : { tag }),
  }, "gate", { applyDefaults: false });
  if (gatePayload(result).success !== true) throw new Error(`${operation} did not confirm success.`);
}

const markdownNote = note.extend({ markdown: z.string(), revision: z.number().int().nonnegative() });
export type MarkdownOperation =
  | { action: "read"; pageId: string }
  | { action: "create"; title: string; parentId?: string; markdown?: string }
  | { action: "append"; pageId: string; markdown: string; revision?: number }
  | { action: "replace"; pageId: string; markdown: string; revision: number; confirm: true };

const markdownOperations = {
  read: "getWorkspaceMarkdownNote",
  create: "createWorkspaceMarkdownNote",
  append: "appendWorkspaceMarkdownNoteContent",
  replace: "updateWorkspaceMarkdownNoteContent",
};

/** Gate SDK NotesApi v3. Never route a revisioned write through the classic editor. */
export async function gateMarkdownNote(
  bridge: Bridge | undefined, orgId: string, workspaceId: string, op: MarkdownOperation,
) {
  if (!bridge) throw new Error("Markdown v3 requires a Gate token with notes.markdown permissions.");
  const operation = markdownOperations[op.action];
  const args: Record<string, unknown> = { orgId, workspaceId };
  if (op.action === "create") {
    args.body = { title: op.title, parentId: op.parentId ?? "default", markdown: op.markdown ?? "" };
  } else {
    args.noteId = op.pageId;
    if (op.action === "replace") {
      if (op.confirm !== true) throw new Error("Explicit confirmation is required to replace native Markdown.");
      // Gate reads confirm on the operation arguments, outside the Notes API body.
      args.confirm = true;
    }
    if (op.action !== "read") {
      args.body = { markdown: op.markdown, ...(op.revision !== undefined ? { revision: op.revision } : {}) };
    }
  }
  let result: unknown;
  try {
    result = await bridge.toolCall(operation, args, "gate", { applyDefaults: false });
  } catch (error) {
    const message = publicErrorMessage(error);
    if (/\bCONFIRMATION_REQUIRED\b/i.test(message)) {
      throw new Error("Gate requires confirmation. Review the target and the complete change before submitting a confirmed replacement.", { cause: error });
    }
    if (/markdown_note_revision_conflict|\b409\b|revision conflict/i.test(message)) {
      throw new Error("Markdown revision conflict. Read the page again, reconcile the edits, then supply the new revision.", { cause: error });
    }
    throw new Error(`${operation} failed. Check Gate availability and notes.markdown permissions. ${message}`, { cause: error });
  }
  verifyNoteWorkspace(result, workspaceId);
  const parsed = markdownNote.safeParse(gatePayload(result).note);
  if (!parsed.success || (op.action !== "create" && parsed.data.globalId !== op.pageId)) {
    throw new Error(`Invalid response from ${operation}. Verify the page and its revision before retrying.`);
  }
  return parsed.data;
}
