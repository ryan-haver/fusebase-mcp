/** Dashboards MCP mutations. A transport or validation error is never a reason to replay a write. */
import { z } from "zod";
import { publicErrorMessage } from "./error-redaction.js";
import type { FusebaseGateBridge } from "./gate-bridge.js";
import type { BatchPutDashboardRow, DashboardViewColumn } from "./types.js";

const response = z.looseObject({
  success: z.literal(true), message: z.string().default(""), data: z.unknown().optional(),
});
const cell = z.looseObject({
  dashboard_id: z.string().optional(), root_index_value: z.string().optional(), id: z.string().optional(), global_id: z.string().optional(),
});
const batchResponse = z.looseObject({
  success: z.boolean().optional(), error: z.unknown().optional(), message: z.string().optional(),
  data: z.array(cell).nullish(), rows: z.array(cell).optional(),
});
export type BatchResponse = z.infer<typeof batchResponse>;

export function checkedBatchResponse(value: unknown): BatchResponse {
  const result = batchResponse.safeParse(Array.isArray(value) ? { success: true, data: value } : value);
  if (!result.success || (result.data.success === undefined && !result.data.data && !result.data.rows)) {
    throw new Error("Unrecognized batch response. Read the affected rows before retrying.");
  }
  if (result.data.success === false || result.data.error) {
    throw new Error(`Batch update rejected. ${publicErrorMessage(result.data.message ?? result.data.error ?? "Check column values.")}`);
  }
  return result.data;
}

export function validateRows(rows: BatchPutDashboardRow[]) {
  if (!rows.length) throw new Error("Provide one or more rows.");
  const ids = new Set<string>();
  for (const [index, row] of rows.entries()) {
    const id = row.root_index_value;
    if (id !== undefined) {
      if (id.length > 36) throw new Error(`Row ${index + 1} has an ID longer than 36 characters.`);
      if (!id.trim() || id !== id.trim() || ids.has(id)) throw new Error(`Row ${index + 1} has an empty, padded or duplicate ID.`);
      ids.add(id);
    }
    if (!row.create_new_row && (!id || !row.values.length)) throw new Error(`Row ${index + 1} needs an existing row ID and at least one value for an update.`);
    const keys = new Set<string>();
    for (const { item_key: key, value } of row.values) {
      if (key.length > 36) throw new Error(`Row ${index + 1} has a column key longer than 36 characters.`);
      if (!key.trim() || key !== key.trim() || keys.has(key) || value === undefined) {
        throw new Error(`Row ${index + 1} contains an invalid or duplicate column key, or a missing value. Use null to clear a cell.`);
      }
      keys.add(key);
    }
  }
}

/** Resolve friendly values consistently for single-cell edits, row creation and batches. */
export function cellValue(column: Pick<DashboardViewColumn, "type" | "name" | "labels"> & { readonly?: boolean }, value: unknown): unknown {
  if (column.readonly) throw new Error(`Column "${column.name}" is read-only.`);
  if (["lookup", "relation", "child-table-link"].includes(column.type)) {
    throw new Error(`Column "${column.name}" is managed through a relation. Use link_database_rows or unlink_database_rows.`);
  }
  if (value === undefined) throw new Error(`Missing value for "${column.name}". Pass null to clear it.`);
  if (column.type === "label") {
    if (value === null) return [];
    const items = Array.isArray(value) ? value : [value];
    const labels = column.labels;
    if (!labels?.length) return items;
    return items.map(item => {
      const key = String(item);
      const found = labels.find(l => l.nanoid === key);
      if (found) return found.nanoid;
      const names = labels.filter(l => l.name.toLowerCase() === key.trim().toLowerCase());
      if (names.length > 1) throw new Error(`Ambiguous label in "${column.name}". Use the label's nanoid.`);
      if (!names.length) throw new Error(`"${key}" is not an option of label column "${column.name}". Options: ${labels.map(l => l.name).join(", ")}`);
      return names[0].nanoid;
    });
  }
  if (typeof value === "string") {
    const text = value.trim();
    if (column.type === "number" && text && Number.isFinite(Number(text))) return Number(text);
    if (column.type === "boolean" && /^(true|false)$/i.test(text)) return text.toLowerCase() === "true";
  }
  return value;
}

export class DashboardWrites {
  constructor(private readonly bridge: Pick<FusebaseGateBridge, "toolCall">) {}

  private async write(operation: string, args: Record<string, unknown>) {
    const raw: unknown = await this.bridge.toolCall(operation, args, "dashboards", { applyDefaults: false });
    const envelope = z.looseObject({ ok: z.literal(true), data: z.unknown() }).safeParse(raw);
    const reply = envelope.success ? envelope.data.data : raw;
    const result = response.safeParse(reply);
    if (!result.success) {
      const detail = z.object({ message: z.string() }).safeParse(reply);
      throw new Error(`Dashboards ${operation} did not confirm success. ${detail.success ? publicErrorMessage(detail.data.message) + " " : ""}Read the affected records before retrying.`);
    }
    return result.data;
  }

  async batch(dashboardId: string, viewId: string, rows: BatchPutDashboardRow[]) {
    return checkedBatchResponse(await this.write("batchPutDashboardData", { dashboardId, viewId, body: { rows } }));
  }

  deleteRow(dashboardId: string, rowUuid: string) {
    return this.write("deleteDashboardRow", { dashboardId, rowUuid });
  }

  order(dashboardId: string, viewId: string, rows: { row_uuid: string; sort_order: number }[], sectionType: string, sectionKey: string) {
    return this.write("updateDashboardRowOrder", {
      dashboardId, view_id: viewId, section_type: sectionType, section_key: sectionKey, body: { row_orders: rows },
    });
  }

  async link(relationId: string, rows: { source_index: string; target_index: string }[]) {
    return { success: true, data: await this.write("addRelationRows", { relationId, body: { rows } }) };
  }

  async unlink(relationId: string, filter: { source_index?: string; target_index?: string; confirm?: boolean }) {
    const args = {
      relationId, ...(filter.source_index ? { source_index: filter.source_index } : {}),
      ...(filter.target_index ? { target_index: filter.target_index } : {}),
    };
    if (filter.confirm !== true) {
      const preview: unknown = await this.bridge.toolCall("deleteRelationRows", args, "dashboards", { applyDefaults: false });
      return {
        success: false, confirmationRequired: true, preview,
        message: "Preview only. Review the affected rows with the user. Pass confirm=true only after explicit approval.",
      };
    }
    return this.write("deleteRelationRows", { ...args, confirm: true });
  }

  deleteRelation(relationId: string) {
    return this.write("deleteDashboardRelation", { relationId });
  }

  updateFilters(dashboardId: string, viewId: string, body: Record<string, unknown>) {
    return this.write("updateDashboardViewFilters", { dashboardId, viewId, body });
  }

  async createView(dashboardId: string, name: string) {
    const result = await this.write("createViewIntent", { dashboardId, body: { name, column_keys: [] } });
    const view = z.looseObject({
      global_id: z.string().min(1), dashboard_id: z.literal(dashboardId), name: z.string(),
    }).safeParse(result.data);
    if (!view.success) throw new Error("View creation accepted but the returned view ID or dashboard is invalid. Check get_dashboard_detail before retrying.");
    return { ...result, data: view.data };
  }

  async representation(dashboardId: string, viewId: string, representationTemplateId: string, settings?: Record<string, unknown>) {
    const result = await this.write("assignRepresentationToView", {
      dashboardId, viewId, representationTemplateId, body: { is_default: true, ...(settings ? { settings } : {}) },
    });
    return { ...result, data: z.record(z.string(), z.unknown()).parse(result.data ?? {}) };
  }
}
