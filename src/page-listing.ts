import type { FusebaseNote, FusebaseWorkspace, NotesListResponse } from "./types.js";

/** A malformed response cannot establish which objects exist, even if its HTTP request succeeded. */
export class ListingError extends Error {}

export function checkWorkspaces(entries: FusebaseWorkspace[], orgId: string) {
  if (!Array.isArray(entries)) throw new ListingError("Unexpected response to the workspace list request.");
  const seen = new Set<string>();
  for (const ws of entries) {
    if (typeof ws?.workspaceId !== "string" || !ws.workspaceId.trim() || seen.has(ws.workspaceId)) {
      throw new ListingError("Workspace list contains a missing or duplicate workspace ID. Refresh the list.");
    }
    if (ws.orgId != null && ws.orgId !== orgId) {
      throw new ListingError("Workspace list includes a different organization. Check the selected profile.");
    }
    seen.add(ws.workspaceId);
  }
  return entries;
}

type Entry = Pick<FusebaseNote, "globalId"> & { workspaceId?: string };

export function checkPageEntries(
  entries: Entry[], workspaceId: string, seen = new Set<string>(),
) {
  let expected = workspaceId === "default" ? undefined : workspaceId;
  for (const entry of entries) {
    if (typeof entry?.globalId !== "string" || !entry.globalId.trim() || seen.has(entry.globalId)) {
      throw new ListingError("Page listing contains a missing or repeated ID. Restart the listing with fresh data.");
    }
    if (entry.workspaceId != null) {
      expected ??= entry.workspaceId;
      if (typeof entry.workspaceId !== "string" || !entry.workspaceId.trim() || entry.workspaceId !== expected) {
        throw new ListingError("Page listing returned a different workspace. Check the workspace ID.");
      }
    }
    seen.add(entry.globalId);
  }
}

export function checkPageWindow(
  batch: NotesListResponse, workspaceId: string, offset: number, limit: number, seen?: Set<string>,
) {
  if (!Array.isArray(batch?.items) || !Number.isSafeInteger(batch.total) || batch.total < 0 ||
      batch.items.length > limit || (batch.items.length === 0 ? offset < batch.total : offset + batch.items.length > batch.total)) {
    throw new ListingError("Incomplete page listing or inconsistent total. Refresh the list before continuing.");
  }
  checkPageEntries(batch.items, workspaceId, seen);
  return batch;
}
