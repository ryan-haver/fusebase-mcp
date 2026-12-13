import { z } from "zod";
import { gatePayload } from "./gate-bridge.js";

const name = z.string().trim().min(1);
const lookup = z.object({
  operations: z.array(z.object({
    requested: name, found: z.boolean(), operation_id: name.nullish(), required_permission: name.nullish(),
  })),
  permissions: z.array(name),
  missing: z.array(name),
});

/** Only an explicit null on a matched operation means it is public. Never infer a grant. */
export function permissionLookup(reply: unknown, requested: string[]) {
  const parsed = lookup.safeParse(gatePayload(gatePayload(reply)));
  const invalid = "Incomplete or inconsistent Gate permission lookup. Verify the operation IDs and registry before choosing permissions.";
  if (!parsed.success || parsed.data.operations.length !== requested.length) throw new Error(invalid);
  const { permissions, missing } = parsed.data;
  const expected = new Set(permissions);
  if (expected.size !== permissions.length) throw new Error(invalid);
  const seen = new Set<string>();
  let missingIndex = 0;
  const operations = parsed.data.operations.map((entry, index) => {
    const { found, operation_id: operationId, required_permission: requiredPermission } = entry;
    if (entry.requested !== requested[index]) throw new Error(invalid);
    if (found) {
      if (!operationId || requiredPermission === undefined) throw new Error(invalid);
      if (requiredPermission) {
        if (!expected.has(requiredPermission)) throw new Error(invalid);
        seen.add(requiredPermission);
      }
    } else {
      if (operationId || requiredPermission || entry.requested !== missing[missingIndex]) throw new Error(invalid);
      missingIndex++;
    }
    return { requested: entry.requested, found, operationId: operationId ?? null, requiredPermission: requiredPermission ?? null };
  });
  if (seen.size !== expected.size || missingIndex !== missing.length) throw new Error(invalid);
  return { permissions, missing, operations };
}
