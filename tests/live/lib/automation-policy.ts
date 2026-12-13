/** ActivePieces is organization-wide even when a sandbox workspace is selected. */
export const automationWriteTools = [
  "create_automation_folder", "delete_automation_folder", "create_automation_flow",
  "update_automation_flow", "trigger_automation_flow", "delete_automation_flow", "fusebase_work_trigger_n8n",
];
export const automationSkip = "Organization-wide automation writes excluded by FUSEBASE_TEST_AUTOMATIONS=read-only";

export function readOnlyAutomations(mode = process.env.FUSEBASE_TEST_AUTOMATIONS): boolean {
  if (!mode) return false;
  if (mode === "read-only") return true;
  throw new Error("FUSEBASE_TEST_AUTOMATIONS must be read-only or unset");
}

export function skipAutomationWrite(name: string): boolean {
  return readOnlyAutomations() && automationWriteTools.includes(name);
}
