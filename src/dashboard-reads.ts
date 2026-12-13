/** Named read routes for the official Dashboards MCP. Keep web and gateway response shapes aligned. */
import { dataQuery, type DataOptions } from "./dashboard-query.js";
import { pageContentHash } from "./content-hash.js";
import { z } from "zod";
import type { FusebaseGateBridge } from "./gate-bridge.js";
import { publicErrorMessage } from "./error-redaction.js";
import type { DashboardViewColumn } from "./types.js";

const id = z.string().min(1);
const object = z.record(z.string(), z.unknown());
const view = z.looseObject({
  global_id: id, name: z.string(), default_view: z.boolean().optional(),
  representation_type: z.string().nullish(), type: z.string().nullish(),
});
const dashboard = z.looseObject({
  global_id: id, name: z.string(), alias: z.string().nullish(), database_id: id.nullish(),
  root_entity: z.string().nullish(), views: z.array(view).nullish(),
});
const database = z.looseObject({
  global_id: id, title: z.string(), alias: z.string().nullish(), dashboards: z.array(dashboard).nullish(),
});
const viewData = z.looseObject({
  data: z.array(object),
  meta: z.looseObject({
    total: z.number().int().nonnegative(), page: z.number().int().nonnegative(),
    limit: z.number().int().nonnegative(), total_pages: z.number().int().nonnegative(),
    paginationSource: z.literal("returned_rows").optional(),
  }),
});
const pagination = z.object({
  page: z.number().int().positive().nullish(),
  limit: z.number().int().positive().nullish(),
  next_page: z.number().int().positive().nullish(),
  total: z.number().int().nonnegative().nullish(),
});
export type Dashboard = z.infer<typeof dashboard>;
export type Database = z.infer<typeof database>;
export type DashboardResult<T> = { success: boolean; message: string; data: T };
type Page<T> = DashboardResult<T[]> & z.infer<typeof pagination>;

// Parse with loose objects so a schema edit keeps fields introduced by newer versions of FuseBase.
const schemaItem = z.looseObject({
  key: id, name: z.string().nullish(),
  source: object.nullish(), render: object.nullish(), metadata: object.nullish(),
  hidden: z.boolean().nullish(), readonly: z.boolean().nullish(), required: z.boolean().nullish(),
  description: z.string().nullish(),
});
export type SchemaItem = z.infer<typeof schemaItem>;
const viewSchema = z.looseObject({ items: z.array(schemaItem) });
export type ViewSchema = z.infer<typeof viewSchema>;

function canonical(_key: string, value: unknown) {
  return value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a === b ? 0 : 1))
    : value;
}

export function readViewSchema(value: unknown) {
  const response = parse("getDashboardView", object, value);
  if (response.success === false) throw new Error("Could not load the view schema. Check the dashboard and view IDs.");
  const data = parse("getDashboardView", object, response.data ?? response);
  const rawSchema = parse("getDashboardView", viewSchema, data.schema);
  const { items } = rawSchema;
  if (new Set(items.map(item => item.key)).size !== items.length) {
    throw new Error("This view contains duplicate column keys. Refresh its schema before editing.");
  }
  const schemaHash = pageContentHash(JSON.stringify(rawSchema, canonical));
  const columns: DashboardViewColumn[] = items.map(item => ({
    key: item.key, name: item.name ?? "",
    type: String(item.source?.custom_type ?? item.source?.type ?? "unknown"),
    editType: String(item.render?.edit_type ?? "unknown"),
    hidden: Boolean(item.hidden), readonly: Boolean(item.readonly), required: Boolean(item.required),
    description: item.description ?? "", metadata: item.metadata ?? {},
    labels: Array.isArray(item.render?.labels)
      ? parse("getDashboardView", z.array(z.object({ nanoid: id, name: z.string() })), item.render.labels)
      : undefined,
  }));
  return { columns, rawSchema, schemaHash, filters: data.filters };
}

/** Keys are authoritative. Never choose one of several matching display names for a write. */
export function resolveColumn(columns: DashboardViewColumn[], input: string): DashboardViewColumn | undefined {
  const key = columns.find(c => c.key === input);
  if (key) return key;
  const names = columns.filter(c => c.name.toLowerCase() === input.toLowerCase());
  if (names.length > 1) throw new Error(`Ambiguous column name "${input}". Use a column key from get_database_schema (${names.map(c => c.key).join(", ")}).`);
  return names[0];
}

/** Do not pass through unrelated data when the service ignores selectors. Require usable row handles. */
export function checkedViewData(value: unknown, options: DataOptions = {}) {
  const raw = parse("getDashboardViewData", viewData, unwrap("getDashboardViewData", value));
  const ids = options.rowIds && new Set(options.rowIds.map(s => s.trim()));
  const keys = options.columnKeys && new Set(options.columnKeys.map(s => s.trim()));
  const seen = new Set<string>();
  for (const record of raw.data) {
    const key = record.root_index_value;
    if (!(typeof key === "string" && key.trim()) && !(typeof key === "number" && Number.isSafeInteger(key))) {
      throw new Error("A dashboard row is missing a usable root_index_value. Refresh the view before editing rows.");
    }
    const rowId = String(key);
    if (seen.has(rowId)) throw new Error("The dashboard returned duplicate row IDs. Refresh the view before editing rows.");
    seen.add(rowId);
    if (ids && !ids.has(rowId)) throw new Error("The dashboard returned a row outside the requested rowIds.");
    if (keys && Object.keys(record).some(k => k !== "root_index_value" && !keys.has(k))) {
      throw new Error("The dashboard returned data outside the requested columnKeys.");
    }
  }
  // For an empty match, and for an unpaginated cache bypass, FuseBase reports zeros even
  // when returning rows. Validate the entire response above before taking a local page.
  const { page, total, total_pages } = raw.meta;
  if (page === 0) {
    if (total !== 0 || total_pages !== 0 || (raw.data.length && options.cacheStrategy !== "bypass")) {
      throw new Error("Dashboards returned inconsistent pagination. Use cacheStrategy='reset' and retry the read.");
    }
    const requested = options.page ?? 1;
    const limit = options.limit ?? (raw.meta.limit || 200);
    const start = (requested - 1) * limit;
    const size = raw.data.length;
    raw.data = raw.data.slice(start, start + limit);
    raw.meta = {
      ...raw.meta, page: requested, total: size, limit, total_pages: Math.ceil(size / limit),
      paginationSource: "returned_rows",
    };
  } else {
    if (options.page !== undefined && page !== options.page) throw new Error("The service returned a different data page than requested.");
    if ((options.limit !== undefined && raw.data.length > options.limit)
      || (raw.meta.limit > 0 && raw.data.length > raw.meta.limit)) {
      throw new Error("The dashboard returned more rows than requested. Use cacheStrategy='reset' and retry the read.");
    }
  }
  return raw;
}

export function formatRows(
  raw: ReturnType<typeof checkedViewData>, columns: DashboardViewColumn[],
  options: DataOptions & { resolveNames?: boolean },
) {
  const { data: records, meta } = raw;
  const names = new Map(columns.map(col => [col.key, col.name]));
  const keys = new Set<string>();
  for (const row of records) {
    for (const key of Object.keys(row)) if (key !== "root_index_value") keys.add(key);
  }
  const counts = new Map<string, number>();
  for (const name of names.values()) counts.set(name, (counts.get(name) ?? 0) + 1);
  const rows = records.map(({ root_index_value, ...cells }) => {
    const rowUuid = String(root_index_value);
    if (options.resolveNames === false) return { rowUuid, cells };
    const namedCells = Object.fromEntries(Object.entries(cells).map(([key, value]) => {
      const name = names.get(key);
      // Duplicate labels and labels equal to other raw keys keep their unambiguous keys.
      return [name && counts.get(name) === 1 && !keys.has(name) ? name : key, value];
    }));
    return { rowUuid, cells, namedCells };
  });
  return {
    rows, columnKeys: [...keys], meta,
    nextPage: meta.page < meta.total_pages ? meta.page + 1 : null,
    ...(columns.length ? { columns: columns.map(({ key, name, type }) => ({ key, name, type })) } : {}),
  };
}

function parse<T>(operation: string, schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    const path = result.error.issues[0]?.path.join(".") || "response";
    throw new Error(`Dashboards ${operation} returned an invalid ${path}. Cannot verify the result.`);
  }
  return result.data;
}

/** Gateways may wrap the service reply in { ok, data }. Do not unwrap the service's own data field. */
function unwrap(operation: string, value: unknown) {
  const outer = parse(operation, object, value);
  const service = outer.ok === true ? parse(operation, object, outer.data) : outer;
  if (outer.ok === false || service.success === false) {
    const reason = typeof service.message === "string" ? publicErrorMessage(service.message) : "Request was rejected.";
    throw new Error(`Dashboards ${operation} failed. ${reason}`);
  }
  return service;
}

export function nextCatalogPage<T>(result: Page<T>, requested: number): number | null {
  if (result.page != null && result.page !== requested) throw new Error("Dashboards returned a different page than requested.");
  const next = result.next_page ?? null;
  if (requested === 1 && !next && result.total != null && result.total !== result.data.length) {
    throw new Error("Incomplete dashboard catalog. The reported total differs from the result count.");
  }
  if (next != null && (next !== requested + 1 || result.data.length === 0)) {
    throw new Error("Dashboards returned invalid pagination. Listing may be incomplete.");
  }
  return next;
}

/** For callers that need the whole catalog (e.g. exact alias matching), never match against a partial list. */
export async function collectCatalog<T extends { global_id: string }>(read: (page: number) => Promise<Page<T>>): Promise<DashboardResult<T[]>> {
  const seen = new Set<string>();
  const data: T[] = [];
  let page = 1;
  for (let i = 0; i < 1000; i++) {
    const response = await read(page);
    for (const entry of response.data) {
      if (seen.has(entry.global_id)) throw new Error("Duplicate id while paging the dashboard catalog. Repeat the listing.");
      seen.add(entry.global_id);
      data.push(entry);
    }
    const next = nextCatalogPage(response, page);
    if (!next) {
      if (response.total != null && response.total !== data.length) throw new Error("Incomplete dashboard catalog. The reported total differs from the result count.");
      return { success: true, message: response.message, data };
    }
    page = next;
  }
  throw new Error("Dashboard catalog exceeded 1,000 pages. Use a paginated listing.");
}

/** getRelationDetails wraps both SDK envelopes and bare relation replies. */
export function checkRelation(value: unknown, relationId: string, dashboardId?: string) {
  const response = parse("getDashboardRelationById", object, value);
  if (response.success === false) throw new Error("Relation lookup failed. Check the requested IDs.");
  const data = parse("getDashboardRelationById", object, response.data ?? response);
  if (data.global_id !== relationId) throw new Error("Unable to verify the requested relation ID.");
  if (dashboardId !== undefined && (data.deleted_at != null ||
    (data.source_dashboard_id !== dashboardId && data.target_dashboard_id !== dashboardId))) {
    throw new Error("The relation is not active on the specified dashboard. No delete was sent.");
  }
}

type CatalogOperation = "getDashboards" | "getAllDatabases";
type CatalogRequest = (operation: CatalogOperation, args: Record<string, string | number | boolean>) => Promise<unknown>;

/** The web proxy and the Dashboards gateway expose the same catalog contract. */
export class DashboardCatalog {
  constructor(private readonly request: CatalogRequest, private readonly orgId: string) {}

  private async catalogPage<T>(
    operation: CatalogOperation, page: number, limit: number, filters: Record<string, string | boolean>, item: z.ZodType<T>,
  ): Promise<Page<T>> {
    const args = { scope_type: "org", scope_id: this.orgId, ...filters, page, limit };
    const response = unwrap(operation, await this.request(operation, args));
    const result = parse(operation, pagination.extend({
      success: z.literal(true), message: z.string().default(""), data: z.array(item),
    }), response);
    // Expanded catalogs may omit pagination metadata. Request another page after a full batch.
    if (result.total == null && !Object.hasOwn(response, "next_page") && result.data.length === (result.limit ?? limit)) {
      result.next_page = page + 1;
    }
    return result;
  }

  dashboards() {
    return collectCatalog(page => this.catalogPage("getDashboards", page, 100, {}, dashboard));
  }

  databases() {
    return collectCatalog(page => this.catalogPage("getAllDatabases", page, 50, { include_expanded: true }, database));
  }

  async summary(page: number, limit: number, databaseId?: string) {
    const result = await this.catalogPage("getDashboards", page, limit,
      { compact: true, ...(databaseId ? { database_id: databaseId } : {}) }, dashboard);
    if (databaseId && result.data.some(d => d.database_id != null && d.database_id !== databaseId)) {
      throw new Error("The catalog returned a dashboard outside the requested database.");
    }
    return {
      page, limit: result.limit ?? limit, total: result.total ?? null, nextPage: nextCatalogPage(result, page),
      dashboards: result.data.map(item => ({
        dashboardId: item.global_id, name: item.name, alias: item.alias ?? null,
        databaseId: item.database_id ?? databaseId ?? null, entity: item.root_entity ?? null,
        views: item.views?.map(v => ({ viewId: v.global_id, name: v.name, isDefault: v.default_view })) ?? [],
      })),
    };
  }
}

/** Use the dashboard-wide custom rows endpoint so an empty row has an identity even without cells. */
export function rowIds(value: unknown, dashboardId: string, offset: number, limit: number) {
  const op = "listDashboardRows";
  const { data } = parse(op, z.object({
    success: z.literal(true), data: z.array(z.object({ row_uuid: id, dashboard_id: id })),
  }), unwrap(op, value));
  const ids = data.map(row => row.row_uuid);
  if (ids.length > limit || new Set(ids).size !== ids.length || data.some(row => row.dashboard_id !== dashboardId)) {
    throw new Error("Received inconsistent row IDs. Check the dashboard and pagination before continuing.");
  }
  return { dashboardId, rowIds: ids, offset, limit, nextOffset: ids.length === limit ? offset + ids.length : null };
}

export class DashboardReads {
  constructor(private readonly bridge: Pick<FusebaseGateBridge, "toolCall">) {}

  private async read<T>(operation: string, args: Record<string, unknown>, schema: z.ZodType<T>): Promise<T> {
    const value: unknown = await this.bridge.toolCall(operation, args, "dashboards", { applyDefaults: false });
    return parse(operation, schema, unwrap(operation, value));
  }

  private async detail<T extends { global_id: string }>(operation: string, args: Record<string, unknown>, itemId: string, schema: z.ZodType<T>) {
    const response = await this.read(operation, args, z.looseObject({ success: z.literal(true), message: z.string().default(""), data: schema }));
    if (response.data.global_id !== itemId) throw new Error(`Dashboards ${operation} returned a different id than requested.`);
    return response;
  }

  database(databaseId: string) {
    return this.detail("getDatabaseById", { id: databaseId }, databaseId, database);
  }

  dashboard(dashboardId: string) {
    return this.detail("getDashboard", { dashboardId }, dashboardId, dashboard);
  }

  view(dashboardId: string, viewId: string) {
    return this.detail("getDashboardView", { dashboardId, viewId }, viewId, view.extend({ schema: object }));
  }

  async data(dashboardId: string, viewId: string, options?: DataOptions) {
    const raw = await this.bridge.toolCall("getDashboardViewData", { dashboardId, viewId, ...dataQuery(options) }, "dashboards", { applyDefaults: false });
    return checkedViewData(raw, options);
  }

  async relations(dashboardId: string) {
    const op = "findRelationsByDashboardIds";
    const result = await this.read(op, {
      target_dashboard_id: dashboardId, inversive_search: true, include_rows: false,
    }, z.object({
      success: z.literal(true),
      data: z.array(z.looseObject({ global_id: id, source_dashboard_id: id, target_dashboard_id: id })).nullish(),
    }));
    const data = result.data ?? [];
    if (data.some(item => item.source_dashboard_id !== dashboardId && item.target_dashboard_id !== dashboardId)) {
      throw new Error("Dashboards returned a relation outside the requested dashboard.");
    }
    return { success: true, data };
  }

  async templates(page: number, limit: number) {
    const result = await this.read("getTemplates", { page, limit }, z.object({
      success: z.literal(true), message: z.string().default(""),
      data: z.array(z.looseObject({ global_id: id, name: z.string(), root_entity: id, schema: object })),
    }));
    // No total is returned. An exact multiple of limit may require one last empty page.
    return { ...result, page, limit, nextPage: result.data.length === limit ? page + 1 : null };
  }

  async relation(relationId: string, includeRows: boolean) {
    const result = await this.read("getDashboardRelationById", { relationId, include_rows: includeRows },
      z.looseObject({ success: z.literal(true), data: object }));
    checkRelation(result, relationId);
    // getRelationDetails historically wraps the web service response.
    return { success: true, data: result };
  }
}
