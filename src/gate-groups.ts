/** Directory group membership and workspace assignment are distinct from effective permissions. */
import { z } from "zod";
import { gateItem, gateList, type FusebaseGateBridge } from "./gate-bridge.js";
import { checkCancelled } from "./request-context.js";

const id = z.string().min(1);
const count = z.number().int().nonnegative();
const group = z.object({
  orgId: id, id, name: z.string(), description: z.string().nullish(),
  memberCount: count.optional(), workspaceCount: count.optional(),
});
const assignment = z.object({
  orgId: id, groupId: id, workspaceId: id, role: id, type: z.enum(["full", "partial"]),
  workspace: z.object({ orgId: id.optional(), id: id.optional(), title: z.string().nullish() }).nullish(),
});
const member = z.object({ orgId: id, groupId: id, userId: count });
type Window = { limit: number; offset: number };
type Filter = Window & { query?: string; workspaceId?: string; userId?: number };

function page<T>(items: T[], { offset, limit }: Window) {
  const next = offset + limit;
  return { offset, limit, total: items.length, nextOffset: next < items.length ? next : null };
}

function projection(entry: z.infer<typeof group>) {
  return { id: entry.id, name: entry.name, description: entry.description,
    memberCount: entry.memberCount, workspaceCount: entry.workspaceCount };
}

function parse<T>(operation: string, schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new Error(`Gate ${operation} returned invalid group data.`);
  return parsed.data;
}

function unique<T>(items: T[], key: (item: T) => string | number, valid: (item: T) => boolean) {
  const seen = new Set<string | number>();
  for (const item of items) {
    if (!valid(item)) throw new Error("Gate returned a group record outside the requested organization, workspace or group.");
    const id = key(item);
    if (seen.has(id)) throw new Error("Gate returned duplicate group records.");
    seen.add(id);
  }
  return items;
}

export class GateGroups {
  constructor(private readonly bridge: Pick<FusebaseGateBridge, "toolCall">, private readonly orgId: string) {
    if (!orgId) throw new Error("Group access requires an organization ID.");
  }

  private read(op: string, args: Record<string, unknown>) {
    checkCancelled();
    return this.bridge.toolCall(op, { orgId: this.orgId, ...args }, "gate", { applyDefaults: false });
  }

  private async assignments(scope: { groupId: string } | { workspaceId: string }) {
    const byGroup = "groupId" in scope;
    const op = byGroup ? "listOrgGroupWorkspaces" : "listWorkspaceGroups";
    const result = await this.read(op, byGroup ? { ...scope, workspace: true } : { ...scope });
    const rows = parse(op, z.array(assignment), gateList(result, "workspaceGroups", op));
    return unique(rows, row => byGroup ? row.workspaceId : row.groupId, row =>
      row.orgId === this.orgId &&
      (byGroup ? row.groupId === scope.groupId : row.workspaceId === scope.workspaceId) &&
      (!row.workspace?.id || row.workspace.id === row.workspaceId) &&
      (!row.workspace?.orgId || row.workspace.orgId === this.orgId));
  }

  async list(filter: Filter) {
    const { workspaceId, userId, query, offset, limit } = filter;
    if (workspaceId === "default") throw new Error("Use the exact workspace ID from list_workspaces to check group assignments.");
    const roles = workspaceId ? await this.assignments({ workspaceId }) : [];
    const links = new Map(roles.map(row => [row.groupId, row]));
    if (workspaceId && !roles.length) return { ...page([], filter), workspaceId, userId, groups: [] };
    const op = userId === undefined ? "listOrgGroups" : "listUserOrgGroups";
    const response = await this.read(op, userId === undefined ? {} : { userId });
    const rows = parse(op, z.array(group), gateList(response, "groups", op));
    unique(rows, row => row.id, row => row.orgId === this.orgId);
    const needle = query?.toLowerCase();
    const groups = rows.filter(row => (!workspaceId || links.has(row.id)) &&
      (!needle || row.name.toLowerCase().includes(needle))).sort((a, b) => a.id.localeCompare(b.id, "en"));
    if (workspaceId && userId === undefined && rows.filter(row => links.has(row.id)).length !== roles.length) {
      throw new Error("The workspace assignments and group directory disagree. Refresh both before reviewing access.");
    }
    return {
      ...page(groups, filter), workspaceId, userId,
      groups: groups.slice(offset, offset + limit).map(row => {
        const link = links.get(row.id);
        return link ? { ...projection(row), role: link.role, type: link.type } : projection(row);
      }),
    };
  }

  async access(groupId: string, view: "workspaces" | "members", paging: Window) {
    const response = await this.read("getOrgGroup", { groupId });
    const record = parse("getOrgGroup", group, gateItem(response, "group"));
    if (record.orgId !== this.orgId || record.id !== groupId) throw new Error("Gate returned an unexpected group.");
    const { offset, limit } = paging;
    const details = { group: projection(record), view };
    if (view === "members") {
      const op = "listOrgGroupMembers";
      const response = await this.read(op, { groupId });
      const rows = parse(op, z.array(member), gateList(response, "members", op));
      unique(rows, row => row.userId, row => row.orgId === this.orgId && row.groupId === groupId);
      const members = rows.sort((a, b) => a.userId - b.userId).slice(offset, offset + limit).map(({ userId }) => ({ userId }));
      return { ...details, ...page(rows, paging), members };
    }
    const rows = await this.assignments({ groupId });
    const assignments = rows.sort((a, b) => a.workspaceId.localeCompare(b.workspaceId, "en"))
      .slice(offset, offset + limit).map(({ workspaceId, role, type, workspace }) => ({
        workspaceId, role, type, workspaceTitle: workspace?.title ?? undefined,
      }));
    return { ...details, ...page(rows, paging), assignments };
  }
}
