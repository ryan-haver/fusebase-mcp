/** Same discovery assertions against the in-process SDK and the built stdio server. */
import type { Client } from "@modelcontextprotocol/client";
import { assert, assertArray, assertBoolean, assertEqual, assertIncludes, assertObject, callTool } from "./harness.js";

const EXPECTED_CORE_TOOLS = 36;
const EXPECTED_ALL_TOOLS = 200;
const EXPECTED_PROMPTS = 17;

type ReadResourceResult = Awaited<ReturnType<Client["readResource"]>>;

export function resourceText(res: ReadResourceResult, uri: string): string {
  const first = res.contents[0];
  assert(first !== undefined, `${uri} should return at least one content item`);
  assert("text" in first && typeof first.text === "string", `${uri} should return text content, not a blob`);
  return first.text as string;
}

/** Only dereference a URI we derived independently from a known QA identity. */
export async function linkedJsonResource(
  client: Client, tool: "search_tasks" | "list_dashboards" | "get_database_rows" | "list_portals",
  args: Record<string, unknown>, uri: string,
): Promise<unknown> {
  const result = await client.callTool({ name: tool, arguments: { ...args, includeLinks: true } });
  assert(!result.isError && Array.isArray(result.content) && result.content.some(part =>
    part.type === "resource_link" && part.uri === uri && part.mimeType === "application/json"),
  tool + " returned a link for the selected fixture");
  const resource = await client.readResource({ uri });
  assertEqual(resource.contents[0]?.uri, uri, tool + " resource URI");
  assertEqual(resource.contents[0]?.mimeType, "application/json", tool + " resource type");
  return JSON.parse(resourceText(resource, uri));
}

export async function verifyProtocol(client: Client, workspaceId: string) {
  let tierNotifications = 0;
  client.setNotificationHandler("notifications/tools/list_changed", () => { tierNotifications++; });
  if (client.getProtocolEra() === "modern") await client.listen({ toolsListChanged: true });
  // ─── 1. Resources ─────────────────────────────────────────────
  console.log("\n── 1. MCP resources ──");
  const resourcesRes = await client.listResources();
  assertEqual(resourcesRes.resources.length, 10, "resource count");
  assertEqual(new Set(resourcesRes.resources.map(r => r.uri)).size, resourcesRes.resources.length, "unique resource URIs");

  const wsText = resourceText(await client.readResource({ uri: "fusebase://workspaces" }), "fusebase://workspaces");
  const parsedWorkspaces: unknown = JSON.parse(wsText);
  assertArray(parsedWorkspaces, "fusebase://workspaces", 1);
  assert(
    parsedWorkspaces.some(w => {
      assertObject(w, "workspace");
      return w.workspaceId === workspaceId;
    }),
    `Sandbox workspace ${workspaceId} should be listed by fusebase://workspaces`,
  );

  const guidesIndexText = resourceText(await client.readResource({ uri: "fusebase://guides/index" }), "fusebase://guides/index");
  const articleUri = /\]\((fusebase:\/\/guides\/[^/\s)]+\/[^/\s)]+)\)/.exec(guidesIndexText)?.[1];
  assert(articleUri, "The guide index should link to a local article. Run npm run guides:fetch before the full live suite.");
  const article = resourceText(await client.readResource({ uri: articleUri }), articleUri);
  assert(article.trim().length > 0, "An indexed guide should return Markdown");

  const connText = resourceText(await client.readResource({ uri: "fusebase://work/connectors" }), "fusebase://work/connectors");
  const connData = JSON.parse(connText);
  assertArray(connData.featuredServices, "fusebase://work/connectors featuredServices", 1);

  for (const item of resourcesRes.resources.filter(r => r.uri.startsWith("skill://") || r.uri.startsWith("ui://"))) {
    const body = resourceText(await client.readResource({ uri: item.uri }), item.uri);
    assert(body.trim().length > 0, `empty packaged resource ${item.uri}`);
    if (item.uri.startsWith("ui://")) assertIncludes(body.toLowerCase(), "<html", "MCP App HTML");
    else assertIncludes(body, "name:", "skill metadata");
  }
  const completion = await client.complete({
    ref: { type: "ref/prompt", name: "summarize-page" }, argument: { name: "contentVersion", value: "mark" },
  });
  assertEqual(completion.completion.values[0], "markdown_v3", "page version completion");

  const templatesRes = await client.listResourceTemplates();
  const templates = templatesRes.resourceTemplates;
  assertEqual(templates.length, 10, "resource template count");
  assertEqual(new Set(templates.map(t => t.uriTemplate)).size, templates.length, "unique resource templates");
  console.log(`✅ ${resourcesRes.resources.length} resources, ${templatesRes.resourceTemplates.length} templates`);

  // ─── 2. Prompts ───────────────────────────────────────────────
  console.log("\n── 2. MCP prompts ──");
  const promptsRes = await client.listPrompts();
  const promptNames = promptsRes.prompts.map((p) => p.name);
  for (const expected of [
    "create-sop",
    "summarize-page",
    "build-kanban-project",
    "design-automation-workflow",
    "build-hosted-app",
    "build-event-bridge",
    "orchestrate-multi-agent-swarm",
    "launch-client-portal",
    "workspace-activity-digest",
    "audit-page-governance",
    "build-relational-database",
    "import-knowledge-base",
    "configure-ai-persona",
    "crm-seed-demo-data",
    "portal-embedded-app",
    "fullstack-app-architecture",
    "token-waste-audit",
  ]) {
    assert(promptNames.includes(expected), `Expected prompt '${expected}' to be listed`);
  }
  assertEqual(promptsRes.prompts.length, EXPECTED_PROMPTS, "prompt count");

  const promptCalls: Array<[string, Record<string, string>]> = [
    ["create-sop", { title: "API Deployment SOP" }],
    ["build-kanban-project", { projectName: "QA milestone" }],
    ["design-automation-workflow", { goal: "Review a test milestone" }],
    ["build-hosted-app", { appName: "QA milestone tracker" }],
    ["build-event-bridge", { sourceService: "Calendar", targetEntity: "Tasks" }],
    ["launch-client-portal", { portalName: "QA", clientCompany: "Example", workspaceId }],
    ["workspace-activity-digest", { workspaceId }],
    ["build-relational-database", { databaseTitle: "QA milestones", primaryEntity: "Project", relatedEntity: "Task" }],
    ["import-knowledge-base", { sourceType: "Markdown Directory", targetWorkspaceId: workspaceId, structureSummary: "Two folders" }],
    ["configure-ai-persona", { personaName: "QA reviewer", specialization: "Milestone reviews" }],
    ["orchestrate-multi-agent-swarm", { objective: "Deploy Vibe Coding Client Portal Widget" }],
    ["crm-seed-demo-data", { industry: "CyberSecurity", companyCount: "5", dealsPerCompany: "3" }],
    ["portal-embedded-app", { appName: "Customer Invoicing Portal" }],
    ["fullstack-app-architecture", { appName: "Realtime Analytics Dashboard" }],
    ["token-waste-audit", { focusArea: "general" }],
  ];
  for (const [name, args] of promptCalls) {
    const prompt = await client.getPrompt({ name, arguments: args });
    assertArray(prompt.messages, `prompt '${name}' messages`, 1);
    if (name === "crm-seed-demo-data") {
      assertIncludes(JSON.stringify(prompt.messages), "insert 5 realistic demo companies", "CRM company count");
      assertIncludes(JSON.stringify(prompt.messages), "insert 15 deals", "CRM calculated deal count");
    }
  }
  console.log(`✅ ${promptsRes.prompts.length} prompts; ${promptCalls.length} rendered`);

  // ─── 3. Tool tiers ────────────────────────────────────────────
  console.log("\n── 3. Tool listing & tier switching ──");
  const coreToolsRes = await client.listTools();
  assertEqual(coreToolsRes.tools.length, EXPECTED_CORE_TOOLS, "core tool count");
  const coreNames = new Set(coreToolsRes.tools.map((t) => t.name));
  for (const expected of [
    "list_workspaces",
    "create_page",
    "update_page",
    "move_page",
    "delete_page",
    "get_page_content",
    "append_page_content",
    "update_page_content",
    "list_folders",
    "create_folder",
    "create_task",
    "update_task",
    "delete_task",
    "check_session_health",
    "list_agent_profiles",
    "switch_active_profile",
    "set_tool_tier",
  ]) {
    assert(coreNames.has(expected), `Expected core tool '${expected}' to be registered`);
  }

  const tierRes = await callTool(client, "set_tool_tier", { tier: "all" });
  assertIncludes(tierRes, "Current tier: all", "set_tool_tier response");
  const allToolsRes = await client.listTools();
  const allNames = new Set(allToolsRes.tools.map((t) => t.name));
  for (const expected of [
    "create_interactive_app_page",
    "fusebase_cli_status",
    "fusebase_cli_init",
    "fusebase_cli_list_apps",
    "fusebase_cli_deploy",
    "create_automation_flow",
    "update_automation_flow",
    "delete_automation_flow",
    "trigger_automation_flow",
    "create_portal",
    "get_portal",
    "get_portal_theme",
    "get_portal_navigation_menu",
    "get_workspace_portal",
    "publish_page_to_portal",
    "check_portal_availability",
    "fusebase_swarm_init",
    "fusebase_swarm_task_transition",
    "get_ai_assistant_state",
    "list_ai_agent_threads",
    "get_ai_agent_favorites",
    "get_agent_public_profile",
    "list_ai_agent_categories",
    "get_dashboard_templates",
    "get_database_entity_templates",
    "get_member_roles",
    "get_workspace_members_v1",
    "get_tasks_workspace_summary",
    "get_billing_info",
    "get_user_preferences",
    "set_sidebar_collapsed",
    "list_portal_clients",
    "invite_portal_client",
    "create_portal_magic_link",
    "list_automation_flows",
    "list_automation_pieces",
    "list_automation_folders",
    "create_automation_folder",
    "delete_automation_folder",
    "get_automation_user",
    "delete_page",
    "create_database",
    "get_task_time_tracking",
    "get_automation_flags",
    "get_workspace_premium_status",
    "get_active_import_status",
    "get_org_trials",
    "fusebase_cli_sidecar_add",
    "fusebase_cli_sidecar_list",
    "fusebase_cli_sidecar_remove",
    "fusebase_cli_secret_create",
    "fusebase_cli_secret_list",
    "fusebase_cli_logs",
    "fusebase_cli_app_update",
    "resolve_database_alias",
    "batch_put_database_data",
    "link_database_rows",
    "list_isolated_stores",
    "fusebase_work_run_agent",
    "fusebase_work_scrape_url",
    "fusebase_work_trigger_n8n",
    "fusebase_token_list",
    "fusebase_token_create",
    "fusebase_token_get",
    "fusebase_token_revoke",
    "fusebase_token_permission_catalog",
    "fusebase_gate_whoami",
    "fusebase_direct_tool_call",
    "stage_portal_page",
    "attach_gate_file",
    "list_portal_blocks",
    "get_portal_block",
  ]) {
    assert(allNames.has(expected), `Expected extended tool '${expected}' to be registered`);
  }
  assertEqual(allToolsRes.tools.length, EXPECTED_ALL_TOOLS, "total tool count after set_tool_tier");
  assertEqual(allNames.size, allToolsRes.tools.length, "unique tool names");
  assertEqual(tierNotifications, 1, "one notification when enabling extended tools");
  for (const tool of allToolsRes.tools) {
    assertEqual(tool.outputSchema?.type, "object", `${tool.name} output schema`);
    assertBoolean(tool.annotations?.readOnlyHint, `${tool.name}.readOnlyHint`);
    assertBoolean(tool.annotations?.destructiveHint, `${tool.name}.destructiveHint`);
    if (/(^|_)(delete|revoke|remove|unlink)(_|$)/.test(tool.name)) {
      assertEqual(tool.annotations?.destructiveHint, true, `${tool.name} destructive annotation`);
    }
  }
  await callTool(client, "set_tool_tier", { tier: "core" });
  assertEqual((await client.listTools()).tools.length, EXPECTED_CORE_TOOLS, "return to core tool count");
  assertEqual(tierNotifications, 2, "one notification when disabling extended tools");
  const disabled = await client.callTool({ name: "get_org_usage", arguments: {} })
    .then(() => undefined, (error: unknown) => error);
  assert(disabled instanceof Error && "code" in disabled, "disabled tools must reject the request");
  assertEqual(disabled.code, -32602, "disabled tool protocol error code");
  assertEqual(disabled.message, "Tool get_org_usage disabled", "disabled tool rejection");
  await callTool(client, "set_tool_tier", { tier: "core" });
  await client.listTools();
  assertEqual(tierNotifications, 2, "no notification for unchanged tier");
  await callTool(client, "set_tool_tier", { tier: "all" });
  assertEqual((await client.listTools()).tools.length, EXPECTED_ALL_TOOLS, "re-enable all tools");
  assertEqual(tierNotifications, 3, "one notification when re-enabling extended tools");
  console.log(`✅ ${coreToolsRes.tools.length} core tools -> ${allToolsRes.tools.length} after tier switch`);
}
