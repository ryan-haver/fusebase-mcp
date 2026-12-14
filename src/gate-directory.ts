/** Project directory results to the fields exposed by the corresponding MCP tools. */
import { z } from "zod";
import { keyedWriteLock } from "./write-lock.js";
import { gateList, gatePayload, type FusebaseGateBridge } from "./gate-bridge.js";

const orgUser = z.object({
  id: z.number(), role: z.string(), firstname: z.string().nullish(), lastname: z.string().nullish(),
  username: z.string().nullish(), email: z.string().nullish(),
});
const workspaceMember = z.object({
  id: z.string(), userId: z.number(), role: z.string(), privileges: z.array(z.string()).nullish(),
});
const id = z.string().min(1);
const portal = z.looseObject({ id, workspaceId: id, orgId: id, domain: z.string().optional() });
const withPortalLock = keyedWriteLock();
const stagedPage = z.object({
  blockId: id, branchId: id, menuItemId: id, noteId: id, pageId: id, seqs: z.array(z.number().int().nonnegative()).min(1),
  staged: z.literal(true), url: z.string(),
});

export interface PortalDraft {
  workspaceId: string;
  portalId: string;
  noteId: string;
  title?: string;
  parentId?: string;
  positionType?: "top" | "sidebar" | "footer";
}

const block = z.object({
  blockId: id, draftOnly: z.boolean(), editOperation: z.string().nullable(), place: z.string(),
  templateType: z.string().nullable(), title: z.string(), type: z.string(),
});
const object = z.record(z.string(), z.unknown());
const menuEntry = z.object({
  id, type: id, name: z.string(), index: z.number(), positionType: z.string(), slug: z.string(), visible: z.boolean(),
  noteId: id.nullish(), pageId: id.nullish(), path: z.string().nullish(), children: z.array(z.unknown()),
});
type Entry = Omit<z.infer<typeof menuEntry>, "children"> & { children: Entry[] };

function menu(items: unknown[], depth = 0): Entry[] {
  if (depth > 64) throw new Error("The portal navigation tree exceeds the maximum depth.");
  return items.map(item => {
    const entry = parse("listPortalContent", menuEntry, item);
    return { ...entry, children: menu(entry.children, depth + 1) };
  });
}

/** Preserve the navigation tree for browsing. An exact ID filter returns matching items only. */
function matchingPages(entries: Entry[], noteId: string): Entry[] {
  const hits: Entry[] = [];
  for (const entry of entries) {
    if (entry.noteId === noteId || entry.pageId === noteId) hits.push({ ...entry, children: [] });
    hits.push(...matchingPages(entry.children, noteId));
  }
  return hits;
}

/** Portal memberships can include a login link. An ordinary directory listing never needs it. */
const portalClient = z.object({
  id: z.string().optional(), userId: z.number().optional(), workspaceId: z.string().optional(),
  orgRole: z.string().nullish(), role: z.string().nullish(), privileges: z.array(z.string()).nullish(),
  email: z.string().nullish(), firstname: z.string().nullish(), lastname: z.string().nullish(),
});

function parse<T>(op: string, schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new Error(`Gate ${op} returned invalid directory data at ${result.error.issues[0]?.path.join(".") || "root"}.`);
  return result.data;
}

export class GateDirectory {
  constructor(private readonly bridge: Pick<FusebaseGateBridge, "toolCall">, private readonly orgId: string) {}

  private async read(op: string, args: Record<string, unknown> = {}): Promise<unknown> {
    return this.bridge.toolCall(op, { orgId: this.orgId, ...args }, "gate", { applyDefaults: false });
  }

  async users() {
    const op = "listOrgUsers";
    const users = parse(op, z.array(orgUser), gateList(await this.read(op, { includeMetadata: false }), "users", op));
    return users.map(user => ({
      userId: user.id, role: user.role, email: user.email,
      name: [user.firstname, user.lastname].filter(Boolean).join(" ") || user.username || undefined,
    }));
  }

  async members(workspaceId: string) {
    const op = "listWorkspaceMembers";
    return parse(op, z.array(workspaceMember), gateList(await this.read(op, { workspaceId }), "members", op));
  }

  async portalMembers(workspaceId: string) {
    const op = "listPortalMembers";
    const members = parse(op, z.array(portalClient), gateList(await this.read(op, { workspaceId }), "members", op));
    if (members.some(member => member.workspaceId && member.workspaceId !== workspaceId)) {
      throw new Error("Portal members belong to an unexpected workspace.");
    }
    return members;
  }

  async clients(workspaceId: string) {
    return (await this.portalMembers(workspaceId)).filter(member => member.orgRole === "client");
  }

  async portals(workspaceId?: string) {
    const op = "listPortals";
    const portals = parse(op, z.array(portal), gateList(await this.read(op), "portals", op));
    if (portals.some(p => p.orgId !== this.orgId)) throw new Error("Gate listPortals returned a different organization.");
    return workspaceId ? portals.filter(p => p.workspaceId === workspaceId) : portals;
  }

  async findPortal(filter: { workspaceId?: string; portalId?: string; portalDomain?: string }) {
    const domain = filter.portalDomain?.trim().toLowerCase();
    if (!filter.portalId && !filter.workspaceId && !domain) throw new Error("Provide a portal ID, workspace ID or portal domain.");
    const matches = (await this.portals(filter.workspaceId)).filter(p =>
      (!filter.portalId || p.id === filter.portalId) && (!domain || p.domain?.toLowerCase() === domain));
    if (!matches.length) throw new Error("No portal matched the selected workspace, portal ID or domain.");
    if (matches.length !== 1) throw new Error("Several portals match. Check list_portals and specify an exact portal ID.");
    return matches[0];
  }

  async content(workspaceId: string, noteId?: string, portalId?: string) {
    const chosen = await this.findPortal({ workspaceId, portalId });
    const op = "listPortalContent";
    const items = menu(gateList(await this.read(op, { portalId: chosen.id }), "items", op));
    return noteId ? matchingPages(items, noteId) : items;
  }

  /** Stage only the requested existing note. Never publish other people's pending changes. */
  async stage({ workspaceId, portalId, noteId, ...options }: PortalDraft) {
    if (options.positionType && options.parentId) throw new Error("Specify a parentId or a positionType. A nested item inherits its parent's bar.");
    return withPortalLock(JSON.stringify([this.orgId, portalId]), async () => {
      await this.portal(portalId, workspaceId);
      const op = "listPortalContent";
      const items = menu(gateList(await this.read(op, { portalId }), "items", op));
      if (matchingPages(items, noteId).length) {
        throw new Error("This note already appears in the portal. Review get_portal_pages before making further changes.");
      }
      const raw = await this.bridge.toolCall("addPortalInternalSpacePage", {
        orgId: this.orgId, portalId, body: { noteId, ...options },
      }, "gate", { applyDefaults: false });
      const result = stagedPage.safeParse(gatePayload(raw));
      if (!result.success || result.data.noteId !== noteId) {
        throw new Error("Portal draft was not confirmed. Check the portal customizer before retrying.");
      }
      return { ...result.data, workspaceId, portalId, published: false };
    });
  }

  async theme(filter: { workspaceId?: string; portalId?: string; portalDomain?: string }) {
    const item = await this.findPortal(filter);
    const { style, header } = await this.portal(item.id, item.workspaceId);
    return { portalId: item.id, workspaceId: item.workspaceId, style: style ?? null, header: header ?? null };
  }

  async blocks(portalId: string, pageId: string) {
    const op = "listPortalPageBlocks";
    return parse(op, z.array(block), gateList(await this.read(op, { portalId, pageId }), "blocks", op));
  }

  async block(portalId: string, pageId: string, blockId: string) {
    const op = "getPortalBlock";
    const value = gatePayload(await this.read(op, { portalId, pageId, blockId }));
    const detail = parse(op, block.extend({ kind: z.string().nullable(), layout: object, settings: object.nullable() }), value);
    if (detail.blockId !== blockId) throw new Error("Gate getPortalBlock returned a different block than requested.");
    return detail;
  }

  async portal(portalId: string, workspaceId: string) {
    const value = gatePayload(await this.read("getPortal", { portalId }));
    const detail = parse("getPortal", portal, value);
    if (detail.id !== portalId || detail.workspaceId !== workspaceId || detail.orgId !== this.orgId) {
      throw new Error("Gate getPortal returned a portal that does not match the selected workspace.");
    }
    return detail;
  }
}
