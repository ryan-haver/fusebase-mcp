import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runPortalFixture, withDisposableWorkspace, cleanupPortalFixture, type PortalFixtureApi, type FixtureUser } from "../live/lib/portal-fixture.js";
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function fixture(fail: "none" | "create" | "invite" | "link" = "none") {
  const dir = mkdtempSync(join(tmpdir(), "fusebase-portal-test-")); dirs.push(dir);
  const state = { users: [] as FixtureUser[], workspaces: [] as Array<{id: string; title: string}>, portals: [] as Array<{id: string; workspaceId: string}>, links: 0 };
  const api: PortalFixtureApi = {
    users: async () => state.users,
    pending: async () => false,
    clients: async () => state.users.filter(u => u.role === "client").map(u => ({ userId: u.id, email: u.email })),
    linkCount: async () => state.links,
    workspaces: async () => state.workspaces,
    workspace: async id => state.workspaces.find(w => w.id === id),
    portals: async () => state.portals,
    createWorkspace: async title => { state.workspaces.push({ id: "owned-ws", title }); if (fail === "create") throw new Error("lost response"); return "owned-ws"; },
    createPortal: async workspaceId => { state.portals.push({ id: "owned-portal", workspaceId }); },
    invite: async (_portal, email) => { state.users.push({ id: 42, email, role: "client" }); state.links++; if (fail === "invite") throw new Error("lost invite response"); return 42; },
    magicLink: async () => { state.links++; if (fail === "link") throw new Error("verification failure"); },
    revokeLinks: async () => { state.links = 0; },
    removeMember: async id => { state.users = state.users.filter(user => user.id !== id); },
    deletePortal: async id => { state.portals = state.portals.filter(p => p.id !== id); },
    deleteWorkspace: async id => { state.workspaces = state.workspaces.filter(w => w.id !== id); },
  };
  return { api, state, file: join(dir, "journal.json") };
}
it.each(["none", "create", "invite", "link"] as const)("cleans up after %s outcomes including lost write responses", async fail => {
  const { api, state, file } = fixture(fail);
  const result = runPortalFixture(api, "qa@example.invalid", "org", file);
  if (fail === "none") await result; else await expect(result).rejects.toThrow();
  expect(state).toEqual({ users: [], workspaces: [], portals: [], links: 0 });
  expect(JSON.parse(readFileSync(file, "utf8")).complete).toBe(true);
});
it("removes the disposable workspace on test failure without accessing memberships or links", async () => {
  const { api, state, file } = fixture();
  const admin = (["users", "pending", "clients", "linkCount", "invite", "magicLink", "revokeLinks", "removeMember"] as const).map(key => vi.spyOn(api, key));
  await expect(withDisposableWorkspace(api, "org", file, async (record, save) => {
    record.portalCreateStarted = true;
    save();
    await api.createPortal(record.workspaceId, record.marker);
    throw new Error("lost portal response");
  })).rejects.toThrow("lost portal response");
  for (const call of admin) expect(call).not.toHaveBeenCalled();
  expect(state.portals).toEqual([]);
  expect(state.workspaces).toEqual([]);
  const saved = JSON.parse(readFileSync(file, "utf8"));
  expect(saved.complete).toBe(true);
  expect(saved.email).toBeUndefined();
  await expect(withDisposableWorkspace(api, "org", file, vi.fn())).rejects.toThrow("overwrite");
});

it("refuses another portal or workspace even with the expected title", async () => {
  const { api, state } = fixture();
  const journal = { marker: "QA-marker", workspaceId: "owned", portalId: "original", orgId: "org", startedAt: new Date().toISOString() };
  state.workspaces.push({ id: "owned", title: journal.marker });
  state.portals.push({ id: "later", workspaceId: "owned" });
  await expect(cleanupPortalFixture(api, journal, vi.fn())).rejects.toThrow("Unexpected portal");
  expect(journal.portalId).toBe("original");
  api.workspace = async () => ({ id: "someone-else", title: journal.marker });
  await expect(cleanupPortalFixture(api, journal, vi.fn())).rejects.toThrow("disagree");
  expect(state.workspaces).toHaveLength(1);
  expect(state.portals).toHaveLength(1);
});

it("keeps ambiguous workspace creation outcomes for review", async () => {
  const { api, state } = fixture();
  const journal = { marker: "QA-marker", workspaceCreateStarted: true, orgId: "org", startedAt: new Date().toISOString() };
  state.workspaces.push({ id: "a", title: journal.marker }, { id: "b", title: journal.marker });
  await expect(cleanupPortalFixture(api, journal, vi.fn())).rejects.toThrow("Ambiguous");
  expect(state.workspaces).toHaveLength(2);
});

it.each(["before", "during"] as const)("preserves invitations created %s setup", async timing => {
  const { api, state, file } = fixture();
  api.pending = async () => timing === "before" || state.portals.length > 0;
  const invite = vi.spyOn(api, "invite");
  const remove = vi.spyOn(api, "removeMember");
  await expect(runPortalFixture(api, "qa@example.invalid", "org", file)).rejects.toThrow("pending invitation");
  expect(invite).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
  expect(state.workspaces).toHaveLength(0);
});

it("does not count an invitation's initial link as an independently issued link", async () => {
  const { api, state, file } = fixture();
  api.magicLink = async () => {};
  await expect(runPortalFixture(api, "qa@example.invalid", "org", file)).rejects.toThrow("issuance not verified");
  expect(state).toEqual({ users: [], workspaces: [], portals: [], links: 0 });
});

it("requires the client to belong to the exact temporary portal before removal", async () => {
  const { api, state, file } = fixture();
  api.clients = async () => [];
  const remove = vi.spyOn(api, "removeMember");
  await expect(runPortalFixture(api, "qa@example.invalid", "org", file)).rejects.toThrow("Refusing removal");
  expect(remove).not.toHaveBeenCalled();
  expect(state.workspaces).toHaveLength(1);
  expect(JSON.parse(readFileSync(file, "utf8")).complete).not.toBe(true);
});

it("refuses pre-existing membership without changing it", async () => {
  const { api, state, file } = fixture();
  state.users.push({ id: 1, email: "qa@example.invalid", role: "owner" });
  const create = vi.spyOn(api, "createWorkspace");
  await expect(runPortalFixture(api, "qa@example.invalid", "org", file)).rejects.toThrow("already has");
  expect(create).not.toHaveBeenCalled(); expect(state.users[0].role).toBe("owner");
});
it("preserves the journal and reports failed cleanup, then supports recovery", async () => {
  const { api, state, file } = fixture();
  const remove = api.removeMember;
  api.removeMember = async () => { throw new Error("temporary upstream failure"); };
  await expect(runPortalFixture(api, "qa@example.invalid", "org", file)).rejects.toThrow("cleanup incomplete");
  const saved = JSON.parse(readFileSync(file, "utf8")); expect(saved.complete).not.toBe(true);
  api.removeMember = remove;
  await cleanupPortalFixture(api, saved, () => {});
  expect(state.users).toEqual([]); expect(saved.complete).toBe(true);
});

it("does not remove a membership when invitation was never attempted", async () => {
  const {api,state} = fixture();
  state.users.push({id:9,email:"qa@example.invalid",role:"client"});
  await cleanupPortalFixture(api, {marker:"QA-fixture",email:"qa@example.invalid",startedAt:new Date().toISOString(),orgId:"org"}, () => {});
  expect(state.users).toHaveLength(1);
});
it("refuses to delete a journaled workspace whose identity changed", async () => {
  const {api,state} = fixture();
  state.workspaces.push({id:"workspace",title:"Real workspace"});
  await expect(cleanupPortalFixture(api, {marker:"QA-fixture",email:"qa@example.invalid",startedAt:new Date().toISOString(),orgId:"org",workspaceId:"workspace"}, () => {})).rejects.toThrow("title changed");
  expect(state.workspaces).toHaveLength(1);
});

it("recovers a portal workspace hidden from the normal workspace list", async () => {
 const {api,state,file}=fixture();
 api.workspaces=async()=>[];
 await runPortalFixture(api,"qa@example.invalid","org",file);
 expect(state.workspaces).toEqual([]);expect(state.portals).toEqual([]);expect(state.users).toEqual([]);
});
it("keeps the workspace and portal recoverable if link revocation fails",async()=>{
 const {api,state,file}=fixture();api.revokeLinks=async()=>{throw new Error("revocation unavailable")};
 await expect(runPortalFixture(api,"qa@example.invalid","org",file)).rejects.toThrow("revocation unavailable");
 expect(state.workspaces).toHaveLength(1);expect(state.portals).toHaveLength(1);
 expect(JSON.parse(readFileSync(file,"utf8")).complete).not.toBe(true);
});

it("retains the portal if an invited client gains manager access", async () => {
  const { api, state, file } = fixture();
  const clients = api.clients;
  api.clients = async workspaceId => (await clients(workspaceId)).map(c => ({ ...c, isPortalManager: true }));
  const revoke = vi.spyOn(api, "revokeLinks");
  const remove = vi.spyOn(api, "removeMember");
  await expect(runPortalFixture(api, "qa@example.invalid", "org", file)).rejects.toThrow("Unexpected client access");
  expect(revoke).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
  expect(state.portals).toHaveLength(1);
  expect(state.users).toHaveLength(1);
});

it("checks workspace identity again immediately before removal", async () => {
  const { api, state } = fixture();
  const journal = { marker: "QA-fixture", orgId: "org", startedAt: new Date().toISOString(), workspaceId: "owned" };
  state.workspaces.push({ id: "owned", title: journal.marker });
  const lookup = api.workspace;
  let reads = 0;
  api.workspace = async id => ++reads === 1 ? lookup(id) : { id, title: "Changed" };
  const remove = vi.spyOn(api, "deleteWorkspace");
  await expect(cleanupPortalFixture(api, journal, vi.fn())).rejects.toThrow("identity changed");
  expect(remove).not.toHaveBeenCalled();
  expect(state.workspaces).toHaveLength(1);
});

it("does not act on a completed recovery journal", async () => {
  const { api } = fixture();
  const list = vi.spyOn(api, "workspaces");
  await cleanupPortalFixture(api, { marker: "QA-fixture", orgId: "org", startedAt: new Date().toISOString(), complete: true }, vi.fn());
  expect(list).not.toHaveBeenCalled();
});

it("keeps a lost creation response unresolved until the workspace becomes visible", async () => {
  const { api, state, file } = fixture("create");
  const list = api.workspaces;
  api.workspaces = async () => [];
  await expect(runPortalFixture(api, "qa@example.invalid", "org", file)).rejects.toThrow("creation outcome is uncertain");
  const saved = JSON.parse(readFileSync(file, "utf8"));
  expect(saved.workspaceCreateStarted).toBe(true);
  expect(saved.complete).not.toBe(true);
  expect(state.workspaces).toHaveLength(1);
  api.workspaces = list;
  await cleanupPortalFixture(api, saved, () => {});
  expect(saved.complete).toBe(true);
  expect(state.workspaces).toEqual([]);
});
