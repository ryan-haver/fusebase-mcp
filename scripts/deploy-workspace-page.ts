/**
 * Embed the live project status dashboard into one explicitly selected workspace.
 * npm run deploy:page -- --workspace=<id|exact-title>
 */
import { pathToFileURL } from "node:url";
import { createAppPage } from "../src/app-page.js";
import { clientProvider } from "../src/client-factory.js";
import { loadEnvironment } from "../src/config.js";
import { publicErrorMessage } from "../src/error-redaction.js";
import type { FusebaseWorkspace } from "../src/types.js";

export function selectWorkspace(workspaces: FusebaseWorkspace[], target?: string): FusebaseWorkspace {
  const spec = target?.trim();
  if (!spec) throw new Error("Supply --workspace=<id|exact-title> or FUSEBASE_WORKSPACE_ID.");
  const byId = workspaces.find(w => w.workspaceId === spec);
  if (byId) return byId;
  const byTitle = workspaces.filter(w => w.title.trim().toLowerCase() === spec.toLowerCase());
  if (byTitle.length !== 1) throw new Error("Workspace name is missing or ambiguous. Use an exact workspace ID.");
  return byTitle[0];
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length > 1 || args.some(arg => !arg.startsWith("--workspace="))) {
    throw new Error("Usage: npm run deploy:page -- --workspace=<id|exact-title>");
  }
  await loadEnvironment();
  const spec = args[0]?.slice("--workspace=".length) ?? process.env.FUSEBASE_WORKSPACE_ID;
  const client = await clientProvider()();
  const workspace = selectWorkspace(await client.listWebWorkspaces(), spec);
  if (workspace.orgId !== client.organizationId) throw new Error("Selected workspace does not match the configured organization.");
  console.log(`Creating a dashboard page in "${workspace.title}" (${workspace.workspaceId})`);
  const receipt = await createAppPage(client, {
    workspaceId: workspace.workspaceId,
    title: "FuseBase MCP — Live Platform Status",
    appUrl: "https://fusebase-mcp.thefusebase.app/",
    description: "Engineering metrics, test results and the tool catalog for the FuseBase MCP server.",
  });
  console.log(`Created page ${receipt.id}: ${receipt.pageUrl}`);
  if (!receipt.contentWritten) throw new Error(`${receipt.error}. ${receipt.recovery}`);
  console.log("Dashboard embedded successfully.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error("Deployment failed:", publicErrorMessage(error));
    process.exitCode = 1;
  });
}
