/** Filters accepted by getDashboardViewData and updateDashboardViewFilters. */
import { z } from "zod";

const key = z.string().trim().min(1);
const operator = z.enum([
  "is", "is_not", "contains", "contains_not", "starts_with", "ends_with", "empty", "not_empty",
  "has_any_of", "has_none_of", "greater_than", "less_than", "greater_than_or_equal", "less_than_or_equal",
]);
const value = z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]).optional();
const payload = z.strictObject({ start: z.number().optional(), end: z.number().optional(), timeZone: key.optional() }).optional();
const condition = z.strictObject({ key, operator, value, payload }).superRefine((item, ctx) => {
  const empty = item.operator === "empty" || item.operator === "not_empty";
  if (empty !== (item.value === undefined)) {
    ctx.addIssue({ code: "custom", path: ["value"], message: empty ? "Omit value for empty/not_empty." : "This filter requires a value." });
  }
  if ((item.operator === "has_any_of" || item.operator === "has_none_of") && (!Array.isArray(item.value) || !item.value.length)) {
    ctx.addIssue({ code: "custom", path: ["value"], message: "Provide a nonempty array of strings for this operator." });
  }
});
const keys = z.array(key).min(1).max(100).refine(items => new Set(items).size === items.length, "Remove duplicate IDs or keys.");
const query = z.object({
  rowIds: keys.optional().describe("Only these row IDs (1–100). Use rowUuid from a previous read. Supply rowIds or filters separately."),
  columnKeys: keys.optional().describe("Only return these column keys (1–100) from get_database_schema."),
  filters: z.strictObject({
    logic: z.enum(["AND", "OR"]).default("AND"),
    conditions: z.array(condition).min(1),
  }).optional().describe("Temporary filters. Use key, operator and value in each condition. Use is for equality and omit value for empty/not_empty."),
  sort: z.strictObject({ by: key, order: z.enum(["ASC", "DESC"]) }).optional()
    .describe("Temporary sort by column key and order (ASC or DESC). Does not edit the view."),
  page: z.number().int().positive().optional().describe("Page number, starting at 1"),
  limit: z.number().int().positive().optional().describe("Rows per page. Omit for the service default."),
  cacheStrategy: z.enum(["use", "bypass", "reset"]).optional()
    .describe("Use cached results, bypass for fresh rows without filters or sorting, or reset for a fresh filtered, sorted or paginated read."),
});

export const dataFields = query.shape;
export type DataOptions = z.infer<typeof query>;

export function dataQuery(options?: DataOptions) {
  const { rowIds, columnKeys, filters, sort, page, limit, cacheStrategy } = query.parse(options ?? {});
  // Both FuseBase routes silently ignore filters with exact IDs and bypass skips sorting
  // and filters. Reject those requests instead of returning records the caller excluded.
  if (rowIds && filters) throw new Error("Use rowIds or filters separately. FuseBase ignores filters when rowIds are present.");
  if (cacheStrategy === "bypass" && (filters || sort)) {
    throw new Error("FuseBase bypass skips filters and sort. Use cacheStrategy='reset' for fresh filtered or sorted results.");
  }
  if (rowIds?.some(id => id.includes(","))) throw new Error("Supply one row ID per array entry without commas.");
  return {
    exclude_async_items: true,
    ...(page !== undefined ? { page } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(cacheStrategy ? { cacheStrategy } : {}),
    // The gateway requires an array, but the service parses a single comma-separated value.
    // Repeated row-ID parameters silently return the whole view. Column keys do repeat.
    ...(rowIds ? { root_index_values: [rowIds.join(",")] } : {}),
    ...(columnKeys ? { item_keys: columnKeys } : {}),
    ...(filters ? { filters: JSON.stringify(filters) } : {}),
    ...(sort ? { sort: JSON.stringify(sort) } : {}),
  };
}

/** Serialize the same selectors for the web proxy and the Dashboards gateway. */
export function dataParams(options?: DataOptions) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(dataQuery(options))) {
    for (const item of Array.isArray(value) ? value : [value]) params.append(key, String(item));
  }
  return params.toString();
}

const savedConditions = z.array(z.strictObject({
  column: key.describe("Column key or unambiguous column name"),
  op: z.union([operator, z.enum(["equals", "eq", "ne", "gt", "gte", "lt", "lte"])]).describe("Filter operator. Use is for equality."),
  value, payload,
}));

export const viewFields = {
  name: z.string().trim().min(1).max(255).optional().describe("New view name (web session)"),
  filters: savedConditions.optional().describe("Replace optional filters only. Use an empty array to clear them. Required filters remain in force."),
  filterLogic: z.enum(["AND", "OR"]).optional().describe("How to combine the supplied filter conditions. Defaults to AND."),
  sorts: z.array(z.strictObject({ column: key, direction: z.enum(["asc", "desc"]) })).max(1).optional()
    .describe("One optional saved sort, or an empty array to clear the sort."),
  hidden_columns: z.array(key).optional().describe("Exact set of column keys or unique names to hide. Use an empty array to show all (web session)."),
};
const viewUpdates = z.strictObject({ ...viewFields, expectedSchemaHash: z.string().regex(/^[0-9a-f]{64}$/).optional() });
export type ViewUpdates = z.input<typeof viewUpdates>;

const aliases: Record<string, z.infer<typeof operator>> = {
  eq: "is", equals: "is", ne: "is_not", gt: "greater_than", lt: "less_than",
  gte: "greater_than_or_equal", lte: "less_than_or_equal",
};

/** The service accepts one optional filter group and one optional sort. Preserve the other setting. */
export function planViewUpdate(input: ViewUpdates, previous: unknown, resolve: (name: string) => string) {
  const { name, filters, filterLogic, sorts, hidden_columns } = viewUpdates.parse(input);
  if (filterLogic && !filters) throw new Error("Provide filters when using filterLogic.");
  const hidden = hidden_columns && new Set(hidden_columns.map(resolve));
  if (hidden && hidden.size !== hidden_columns?.length) throw new Error("A column to hide was specified more than once.");
  const changeFilters = filters !== undefined || sorts !== undefined;
  if (!name && !hidden && !changeFilters) throw new Error("Provide one or more changes to the view.");
  if (!changeFilters) return { name, hidden };
  const current = z.object({ optional: z.record(z.string(), z.unknown()).nullish() }).parse(previous ?? {});
  const optional = { ...current.optional };
  if (filters) {
    optional.filters = {
      logic: filterLogic ?? "AND",
      conditions: filters.map(({ column, op, ...rest }) =>
        condition.parse({ key: resolve(column), operator: aliases[op] ?? op, ...rest })),
    };
  }
  if (sorts) {
    const [sort] = sorts;
    optional.sort = sort ? { by: resolve(sort.column), order: sort.direction.toUpperCase() } : {};
  }
  return { name, hidden, filterBody: { filters: { optional } } };
}
