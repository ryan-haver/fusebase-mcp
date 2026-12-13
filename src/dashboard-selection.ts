/** A lookup must identify one destination before any row is read or changed. */
import type { Dashboard, Database } from "./dashboard-reads.js";
import type { DatabaseAliasResolution } from "./types.js";

type View = NonNullable<Dashboard["views"]>[number];
export interface ListedTable {
  dashboardId: string;
  viewId: string;
  entity: string;
  databaseId?: string;
  title?: string;
}

export function defaultView<T extends { global_id: string; default_view?: unknown }>(views: readonly T[] | null | undefined): T | undefined {
  return views?.find(view => view.default_view === true) ?? views?.[0];
}

export function normalizedName(value: unknown) {
  return String(value ?? "").toLowerCase().replace(/[\s_-]+/g, " ").trim();
}

const SYSTEM_ALIASES: Record<string, string[]> = {
  "companies": ["company", "companies"],
  "companies db": ["company", "companies"],
  "deals": ["deal", "deals"],
  "deals db": ["deal", "deals"],
  "deals table": ["deal", "deals"],
  "deals pipeline": ["deal", "deals"],
  "deals all": ["deal", "deals"],
  "meetings": ["meeting", "meetings"],
  "meetings db": ["meeting", "meetings"],
  "trackers": ["tracker", "trackers", "meeting tracker", "meeting trackers"],
  "meeting trackers": ["tracker", "trackers", "meeting tracker", "meeting trackers"],
  "members": ["member", "members"],
  "members db": ["member", "members"],
  "clients": ["client", "clients"],
  "clients db": ["client", "clients"],
  "spaces": ["space", "spaces"],
  "spaces db": ["space", "spaces"],
};

/** Prefer exact IDs, then names and documented aliases. Never choose an arbitrary matching view. */
export function resolveTable(alias: string, dbs: Database[]): DatabaseAliasResolution {
  const normalized = normalizedName(alias);
  if (!normalized) throw new Error("Supply a non-empty database name or alias.");
  const named = (value: unknown) => normalizedName(value) === normalized;
  const id = alias.trim().toLowerCase();
  const systemTargets = Object.hasOwn(SYSTEM_ALIASES, normalized) ? SYSTEM_ALIASES[normalized] : [];
  type Candidate = { db: Database; dash: Dashboard; rank: number; matchedView?: View };
  const candidates: Candidate[] = [];
  for (const db of dbs) {
    const dashboards = db.dashboards ?? [];
    for (const dash of dashboards) {
      const views = dash.views ?? [];
      const byId = views.find(v => v.global_id.toLowerCase() === id);
      const system = systemTargets.includes(normalizedName(dash.name)) || systemTargets.includes(normalizedName(dash.root_entity));
      if (dash.global_id.toLowerCase() === id) candidates.push({ db, dash, rank: 1 });
      else if (byId) candidates.push({ db, dash, rank: 2, matchedView: byId });
      else if (db.global_id.toLowerCase() === id) candidates.push({ db, dash, rank: 3 });
      else if (named(dash.name) || named(dash.alias)) candidates.push({ db, dash, rank: 4 });
      else if (system) candidates.push({ db, dash, rank: 5 });
      else if (named(dash.root_entity)) candidates.push({ db, dash, rank: 6 });
      else {
        const namedViews = views.filter(v => named(v.name));
        if (namedViews.length) {
          for (const matchedView of namedViews) candidates.push({ db, dash, rank: 7, matchedView });
        } else if (named(db.title) || named(db.alias)) candidates.push({ db, dash, rank: 8 });
      }
    }
  }
  if (!candidates.length) return { alias, found: false };
  const bestRank = candidates.reduce((rank, c) => Math.min(rank, c.rank), Infinity);
  const best = candidates.filter(c => c.rank === bestRank);
  if (best.length > 1) {
    const list = best.slice(0, 10).map(c => {
      const view = c.matchedView ? `, viewId ${c.matchedView.global_id}` : "";
      return `"${c.dash.name ?? c.db.title}" (dashboardId ${c.dash.global_id}${view}, database "${c.db.title}")`;
    });
    throw new Error(`Database alias '${alias}' is ambiguous. ${best.length} matches include ${list.join(", ")}. Pass dashboardId and viewId explicitly.`);
  }

  const { db, dash, matchedView } = best[0];
  const preferred = defaultView(dash.views);
  const views = (dash.views ?? []).map((v, idx) => ({
    id: v.global_id, name: v.name || `View ${idx + 1}`, type: v.representation_type ?? v.type ?? undefined,
    isDefault: v === preferred,
  }));
  let viewId = matchedView?.global_id ?? preferred?.global_id;
  if (bestRank === 5 && (normalized === "deals pipeline" || normalized === "deals all")) {
    const pipeline = normalized === "deals pipeline";
    const names = pipeline ? ["deals pipeline", "pipeline"] : ["all deals", "deals all", "all"];
    const byName = views.filter(v => names.includes(normalizedName(v.name)));
    const matches = byName.length ? byName : views.filter(v => pipeline ? v.type === "kanban" : v.type === "table" || v.type === "grid");
    if (matches.length > 1) throw new Error(`View alias '${alias}' is ambiguous. Use viewId from get_dashboard_detail.`);
    viewId = matches[0]?.id ?? viewId;
  }
  const childTables = (db.dashboards ?? []).filter(d => d.global_id !== dash.global_id).map(d => ({
    dashboardId: d.global_id, name: d.name || "Child Table",
    alias: d.alias || (d.name || "").toLowerCase().replace(/\s+/g, "_"),
  }));
  return {
    alias, found: true, databaseId: db.global_id, dashboardId: dash.global_id, dashboardName: dash.name,
    viewId, title: dash.name || db.title, views, childTables: childTables.length ? childTables : undefined,
  };
}

/** Standalone dashboards may only be visible in the dashboard catalog. */
export function uniqueTable(entity: string, tables: ListedTable[]): ListedTable | undefined {
  const key = normalizedName(entity);
  if (!key) throw new Error("Supply a non-empty entity name.");
  const byId = tables.filter(t => t.dashboardId === entity.trim());
  const matches = byId.length ? byId : tables.filter(t => normalizedName(t.entity) === key || normalizedName(t.title) === key);
  const distinct = [...new Map(matches.map(m => [m.dashboardId, m])).values()];
  if (distinct.length > 1) {
    const ids = distinct.slice(0, 10).map(d => d.dashboardId).join(", ");
    throw new Error(`Entity '${entity}' is ambiguous. Matching dashboard IDs include ${ids}. Pass dashboardId explicitly.`);
  }
  return distinct[0];
}
