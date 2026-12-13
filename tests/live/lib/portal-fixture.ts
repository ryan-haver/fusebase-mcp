import { publicErrorMessage } from "../../../src/error-redaction.js";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { atomicWrite } from "../../../src/runtime-data.js";
export interface FixtureUser { id: number; email: string; role: string }
export interface PortalFixtureState {
  marker: string; email?: string; startedAt: string; orgId: string;
  workspaceId?: string; workspaceCreateStarted?: boolean; portalCreateStarted?: boolean; portalId?: string;
  memberId?: number; inviteStarted?: boolean; complete?: boolean;
}
export interface PortalFixtureApi {
  users(): Promise<FixtureUser[]>;
  pending(address: string): Promise<boolean>;
  clients(workspaceId: string): Promise<Array<{
    userId: number; email?: string | null; isFullAccess?: boolean | null; isPortalManager?: boolean | null;
  }>>;
  linkCount(workspaceId: string): Promise<number>;
  createWorkspace(title: string): Promise<string>;
  workspace(id: string): Promise<{id: string; title: string} | undefined>;
  workspaces(): Promise<Array<{ id: string; title: string }>>;
  createPortal(workspaceId: string, title: string): Promise<void>;
  portals(): Promise<Array<{ id: string; workspaceId: string; domain?: string }>>;
  invite(portalId: string, email: string): Promise<number>;
  magicLink(portalId: string, email: string): Promise<void>;
  revokeLinks(workspaceId: string): Promise<void>;
  removeMember(userId: number, joinedAfter: string): Promise<void>;
  deletePortal(id: string): Promise<void>;
  deleteWorkspace(id: string): Promise<void>;
}
/** Recovery only uses the persisted, unique fixture identity and exact returned IDs. */
export async function cleanupPortalFixture(api: PortalFixtureApi, state: PortalFixtureState, save: () => void): Promise<void> {
  if (state.complete) return;
  const workspaces = await api.workspaces();
  if (state.workspaceId && workspaces.some(w => w.id === state.workspaceId && w.title !== state.marker)) throw new Error("Owned workspace title changed; refusing cleanup");
  const matches = workspaces.filter(w => w.title === state.marker);
  if (!state.workspaceId && matches.length > 1) throw new Error("Ambiguous workspace marker; refusing cleanup");
  const id = state.workspaceId ?? (state.workspaceCreateStarted ? matches[0]?.id : undefined);
  if (id && id === process.env.FUSEBASE_WORKSPACE_ID) {
    throw new Error("Refusing to remove the configured sandbox workspace");
  }
  const workspace = id ? await api.workspace(id) : undefined;
  if ((workspace && workspace.id !== id) || (id && !workspace && workspaces.some(w => w.id === id))) {
    throw new Error("Workspace list and detail disagree; refusing cleanup");
  }
  if (state.inviteStarted && !state.email) throw new Error("Invitation recovery requires the original address");
  if (!workspace && !state.workspaceId && state.workspaceCreateStarted) throw new Error("Workspace creation outcome is uncertain; retain the journal and retry recovery after visibility is restored");
  if (workspace && workspace.title !== state.marker) throw new Error("Owned workspace title changed; refusing cleanup");
  if (!workspace && state.portalId && (await api.portals()).some(p => p.id === state.portalId)) throw new Error("Owned portal remains but workspace identity is unavailable; inspect the saved journal");
  if (workspace) { state.workspaceId = workspace.id; save(); }
  // A member or portal read can take time. Re-check the workspace before removal.
  const recheck = async () => {
    if (!workspace) throw new Error("Workspace identity unavailable");
    const current = await api.workspace(workspace.id);
    if (!current || current.id !== workspace.id || current.title !== state.marker) {
      throw new Error("Workspace identity changed during cleanup");
    }
  };
  const failures: unknown[] = [];
  const step = async (fn: () => Promise<void>) => { try { await fn(); } catch (error) { failures.push(error); } };
  if (workspace) {
    const all = await api.portals();
    const portals = all.filter(p => p.workspaceId === workspace.id);
    const portal = portals[0];
    if (portals.length > 1 || (state.portalId && all.some(p => p.id === state.portalId && p.workspaceId !== workspace.id)) ||
        (portal && ((state.portalId && portal.id !== state.portalId) ||
          (!state.portalId && !state.portalCreateStarted && !state.email) ||
          (portal.domain && portal.domain.toLowerCase() !== `${state.marker.toLowerCase()}.p.nimbusweb.me`)))) {
      throw new Error("Unexpected portal in disposable workspace; refusing cleanup");
    }
    if (portal) { state.portalId = portal.id; save(); }
    if (state.inviteStarted) {
      const clients = await api.clients(workspace.id);
      if (clients.some(c => c.email?.trim().toLowerCase() !== state.email ||
          (state.memberId !== undefined && c.userId !== state.memberId) || c.isFullAccess || c.isPortalManager)) {
        throw new Error("Unexpected client access in the test portal. Refusing removal.");
      }
      await step(() => api.revokeLinks(workspace.id));
    }
  }
  if (state.inviteStarted) await step(async () => {
    const address = state.email!;
    const matches = (await api.users()).filter(u => u.email.trim().toLowerCase() === address);
    if (matches.length > 1) throw new Error("Ambiguous test membership");
    const user = matches[0];
    if (user) {
      const roster = workspace && await api.clients(workspace.id);
      if (user.role !== "client" || (state.memberId !== undefined && state.memberId !== user.id) ||
          roster?.length !== 1 || roster[0].userId !== user.id || roster[0].email?.trim().toLowerCase() !== address ||
          roster[0].isFullAccess || roster[0].isPortalManager) {
        throw new Error("Membership identity, portal or role changed. Refusing removal.");
      }
      state.memberId = user.id; save();
      await api.removeMember(user.id, state.startedAt);
      if ((await api.users()).some(u => u.id === user.id)) throw new Error("Disposable membership remains");
    }
    if (await api.pending(address) || (workspace && (await api.clients(workspace.id)).some(c =>
      c.userId === state.memberId || c.email?.trim().toLowerCase() === address))) {
      throw new Error("Temporary invitation or portal client remains");
    }
  });
  if (failures.length) throw new AggregateError(failures, "Portal cleanup incomplete; recover using the saved journal: " + failures.map(publicErrorMessage).join("; "));
  if (workspace && state.portalId) await step(async () => {
    const portal = (await api.portals()).find(p => p.id === state.portalId);
    if (!portal) return;
    if (portal.workspaceId !== workspace.id) throw new Error("Portal workspace changed");
    if (portal.domain && portal.domain.toLowerCase() !== state.marker.toLowerCase() + ".p.nimbusweb.me") {
      throw new Error("Portal domain changed during cleanup");
    }
    await recheck();
    await api.deletePortal(portal.id);
    if ((await api.portals()).some(p => p.id === state.portalId)) throw new Error("Disposable portal remains");
  });
  if (failures.length) throw new AggregateError(failures, "Portal deletion failed; workspace retained for recovery: " + failures.map(publicErrorMessage).join("; "));
  if (workspace) await step(async () => {
    if ((await api.portals()).some(p => p.workspaceId === workspace.id)) throw new Error("Workspace has a portal. Refusing removal.");
    await recheck();
    await api.deleteWorkspace(workspace.id);
    if (await api.workspace(workspace.id) || (await api.workspaces()).some(w => w.id === workspace.id)) throw new Error("Disposable workspace remains");
    if ((await api.portals()).some(p => p.workspaceId === workspace.id || p.id === state.portalId)) throw new Error("Disposable portal remains");
  });
  if (failures.length) throw new AggregateError(failures, "Portal cleanup incomplete; recover using the saved journal: " + failures.map(publicErrorMessage).join("; "));
  state.complete = true; save();
}
/** Keep the administrator-only workspace lifecycle independent of any invitation. */
export async function withDisposableWorkspace(
  api: PortalFixtureApi, orgId: string, file: string,
  task: (state: PortalFixtureState & { workspaceId: string }, save: () => void) => Promise<void>,
  email?: string,
): Promise<void> {
  if (existsSync(file)) throw new Error("Refusing to overwrite an existing recovery journal");
  const state: PortalFixtureState = { marker: `QA-${randomUUID()}`, email, startedAt: new Date().toISOString(), orgId };
  const prior = [...await api.workspaces()];
  if (prior.some(w => w.title === state.marker)) throw new Error("Workspace marker already exists");
  const save = () => atomicWrite(file, JSON.stringify(state, null, 2));
  save();
  let failure: unknown;
  try {
    state.workspaceCreateStarted = true; save();
    const workspaceId = await api.createWorkspace(state.marker);
    if (!workspaceId || prior.some(w => w.id === workspaceId) || workspaceId === process.env.FUSEBASE_WORKSPACE_ID) {
      throw new Error("Expected an entirely new disposable workspace");
    }
    const owned = Object.assign(state, { workspaceId }); save();
    const detail = await api.workspace(workspaceId);
    if (!detail || detail.id !== workspaceId || detail.title !== state.marker) throw new Error("Workspace creation not confirmed");
    await task(owned, save);
  } catch (error) { failure = error; }
  try { await cleanupPortalFixture(api, state, save); }
  catch (cleanupError) {
    if (failure) throw new AggregateError([failure, cleanupError], `Portal execution and cleanup failed: ${publicErrorMessage(failure)}; ${publicErrorMessage(cleanupError)}`, {cause: cleanupError});
    throw cleanupError;
  }
  if (failure) throw failure;
}

export async function runPortalFixture(api: PortalFixtureApi, email: string, orgId: string, file: string): Promise<void> {
  const normalized = email.trim().toLowerCase();
  const checkRecipient = async () => {
    if ((await api.users()).some(user => user.email.trim().toLowerCase() === normalized) || await api.pending(normalized)) {
      throw new Error("Test recipient already has organization membership or a pending invitation. No access changed.");
    }
  };
  await checkRecipient();
  await withDisposableWorkspace(api, orgId, file, async (state, save) => {
    state.portalCreateStarted = true; save();
    await api.createPortal(state.workspaceId, state.marker);
    const portals = (await api.portals()).filter(p => p.workspaceId === state.workspaceId);
    if (portals.length !== 1) throw new Error("Created portal not found by fresh read");
    const portal = portals[0];
    state.portalId = portal.id; save();
    if (portal.domain && portal.domain.toLowerCase() !== state.marker.toLowerCase() + ".p.nimbusweb.me") throw new Error("Unexpected portal domain");
    if (await api.linkCount(state.workspaceId) || (await api.clients(state.workspaceId)).length) throw new Error("Portal must start with no clients or links");
    await checkRecipient();
    state.inviteStarted = true; save();
    state.memberId = await api.invite(portal.id, normalized);
    save();
    const user = (await api.users()).find(u => u.email.toLowerCase() === normalized);
    const members = await api.clients(state.workspaceId);
    const member = members[0];
    if (!user || user.id !== state.memberId || user.role !== "client" || members.length !== 1 ||
        member.userId !== state.memberId || member.email?.trim().toLowerCase() !== normalized ||
        member.isPortalManager || member.isFullAccess) throw new Error("Restricted client invitation not verified");
    const before = await api.linkCount(state.workspaceId);
    await api.magicLink(portal.id, normalized);
    if (await api.linkCount(state.workspaceId) !== before + 1) throw new Error("Sign-in link issuance not verified");
  }, normalized);
}
