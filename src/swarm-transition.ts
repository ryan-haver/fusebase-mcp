import type { FusebaseClient } from "./client.js";
import { cellValue, checkedBatchResponse } from "./dashboard-writes.js";
import { keyedWriteLock } from "./write-lock.js";

const withTask = keyedWriteLock();

interface Transition {
  dashboardId: string;
  viewId: string;
  rowId: string;
  groupByColumnKey: string;
  newStatus: string;
  comment: string;
  nextRole?: string;
  auditColumnKey?: string;
  roleColumnKey?: string;
  profile?: string;
}

/** Resolve the whole change before sending one row patch, including any new audit entry. */
export function transitionTask(client: FusebaseClient, request: Transition) {
  const { dashboardId, viewId, rowId, groupByColumnKey, newStatus, comment, nextRole, auditColumnKey, roleColumnKey } = request;
  // Different views can refer to the same task row. Serialize local transitions across views.
  return withTask(JSON.stringify([client.organizationId, dashboardId, rowId]), async () => {
    if (Boolean(nextRole) !== Boolean(roleColumnKey)) {
      throw new Error("Supply nextRole and roleColumnKey together to record a handover.");
    }
    const keys = [groupByColumnKey, roleColumnKey, auditColumnKey].filter(key => key !== undefined);
    if (new Set(keys).size !== keys.length) throw new Error("Use distinct column keys for status, role and audit.");
    const { columns } = await client.getViewSchema(dashboardId, viewId);
    const column = (key: string) => {
      const col = columns.find(candidate => candidate.key === key);
      if (!col) throw new Error(`Unknown task column "${key}". Check get_database_schema.`);
      if (col.readonly) throw new Error(`Task column "${key}" is read-only.`);
      return col;
    };
    const values = [{ item_key: groupByColumnKey, value: cellValue(column(groupByColumnKey), newStatus) }];
    if (roleColumnKey && nextRole) values.push({ item_key: roleColumnKey, value: cellValue(column(roleColumnKey), nextRole) });
    const audit = {
      timestamp: new Date().toISOString(), actingProfile: request.profile ?? client.activeProfile ?? "default",
      newStatus, comment, handedOverTo: nextRole ?? null,
    };
    if (auditColumnKey) {
      const target = column(auditColumnKey);
      if (!["string", "text", "multiline", "description"].includes(target.type)) {
        throw new Error("The audit column must be a text field.");
      }
      const { rows } = await client.getDatabaseRows(dashboardId, viewId, {
        rowIds: [rowId], columnKeys: [auditColumnKey], resolveNames: false, cacheStrategy: "bypass",
      });
      if (rows.length !== 1 || rows[0].rowUuid !== rowId) {
        throw new Error("Could not verify the task row before appending its audit entry. No transition was sent.");
      }
      const previous = rows[0].cells[auditColumnKey];
      if (previous != null && typeof previous !== "string") {
        throw new Error("The previous audit entry is not text. No transition was sent.");
      }
      const line = `[${audit.timestamp}] ${audit.actingProfile} → ${newStatus}: ${comment}${nextRole ? ` (handed over to ${nextRole})` : ""}`;
      values.push({ item_key: auditColumnKey, value: previous ? `${previous}\n${line}` : line });
    }
    const moveResult = checkedBatchResponse(await client.batchPutDashboardData(dashboardId, viewId, [
      { create_new_row: false, root_index_value: rowId, values },
    ]));
    return {
      success: true, message: `Task ${rowId} moved to "${newStatus}".`,
      audit, auditStored: Boolean(auditColumnKey), handoverStored: Boolean(roleColumnKey),
      ...(!auditColumnKey ? { note: "The audit entry was not stored. Pass auditColumnKey from fusebase_swarm_init to record it." } : {}),
      moveResult,
    };
  });
}
