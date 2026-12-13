import { afterEach, expect, it } from "vitest";
import { AutomationSessionRequiredError, FusebaseClient } from "../../src/client.js";
import { fakeClient, startServer } from "./helpers/server.js";

let session: Awaited<ReturnType<typeof startServer>> | undefined;
afterEach(async () => { await session?.close(); session = undefined; });

const address = { workspaceId: "ws", notesEmail: "route@example.test", userId: 1 };
const directory = { members: [{ userId: 1 }], folders: [], workspaces: [{ globalId: "ws" }], counters: { member: 1 } };
const quota = { count: 3, limit: 10, reached: false };
const query = async (name: string) => {
  const response = await session!.mcp.callTool({ name, arguments: name === "get_org_permissions" ? {} : { workspaceId: "ws" } });
  expect(response.isError).not.toBe(true);
  const first = response.content[0];
  if (first.type !== "text") throw new Error("Expected a text response");
  return { text: JSON.parse(first.text), structured: response.structuredContent };
};

it.each([
  { label: "current", contacts: { ...address, notesEmail: "route" }, entities: directory, limits: quota, permissions: [] },
  { label: "legacy", contacts: [{ ...address, userId: "1" }], entities: [{ id: "1", type: "folder", title: "Test" }], limits: [], permissions: {} },
])("preserves $label workspace text and delivers validated SDK outputs", async ({ contacts, entities, limits, permissions }) => {
  const usage = { deadlineDates: limits, reminders: limits };
  const roles = { workspaceMembers: [], permissions, orgMembers: [], users: [], avatars: [], usage: {} };
  session = await startServer(fakeClient({
    getWorkspaceEmails: async () => contacts,
    getMentionEntities: async () => entities,
    getTaskUsage: async () => usage,
    getOrgPermissions: async () => ({ ...roles, invites: [{ url: "private-invitation" }] }),
  }), { tier: "all" });
  expect(await query("get_workspace_emails")).toEqual({ text: contacts, structured: { emails: Array.isArray(contacts) ? contacts : [contacts] } });
  expect(await query("get_mention_entities")).toEqual({ text: entities, structured: { entities } });
  expect(await query("get_task_usage")).toEqual({ text: usage, structured: usage });
  expect(await query("get_org_permissions")).toEqual({ text: roles, structured: roles });
});

it("keeps routing details out of mismatched workspace results", async () => {
  session = await startServer(fakeClient({
    getWorkspaceEmails: async () => [address, { ...address, workspaceId: "other" }],
  }), { tier: "all" });
  const response = await session.mcp.callTool({ name: "get_workspace_emails", arguments: { workspaceId: "ws" } });
  expect(response.isError).toBe(true);
  expect(JSON.stringify(response)).not.toContain(address.notesEmail);
});

it("retains web tag metadata and gives code the same tag names as Gate", async () => {
  const catalog = { workspaceId: "ws", tags: [{ tag: "operations", id: 1, createdAt: 100 }, "notes"] };
  session = await startServer(fakeClient({ getTags: async () => catalog }));
  expect(await query("get_tags")).toEqual({ text: catalog, structured: { workspaceId: "ws", tags: ["operations", "notes"] } });
});

it("rejects mismatched workspace tag results before exposing text or structured data", async () => {
  const catalog = { workspaceId: "different", tags: ["unrelated-tag"] };
  session = await startServer(fakeClient({ getTags: async () => catalog }));
  const response = await session.mcp.callTool({ name: "get_tags", arguments: { workspaceId: "ws" } });
  expect(response.isError).toBe(true);
  expect(JSON.stringify(response)).not.toContain("unrelated-tag");
});

it("distinguishes the token-only restriction from other automation failures", async () => {
  const tokenOnly = new FusebaseClient({ host: "unit.invalid", orgId: "org", gateToken: "unit" });
  await expect(tokenOnly.ensureAutomationAuth()).rejects.toBeInstanceOf(AutomationSessionRequiredError);
  const unconfigured = new FusebaseClient({ host: "unit.invalid", orgId: "", cookie: "test" });
  await expect(unconfigured.ensureAutomationAuth()).rejects.not.toBeInstanceOf(AutomationSessionRequiredError);
});
