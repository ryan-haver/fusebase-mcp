/**
 * scripts/inspect-hub.ts
 *
 * Developer inspection utility for the FuseBase Client Hub & Portals.
 * Inspects active client portals, custom domains, access permissions,
 * injected custom code/scripts, and invited clients.
 *
 * Usage:
 *   npx tsx scripts/inspect-hub.ts [--profile=<profile>]
 */

import { z } from "zod";
import { publicErrorMessage } from "../src/error-redaction.js";
import { clientProvider } from "../src/client-factory.js";
import { loadEnvironment } from "../src/config.js";

// Parse only displayable metadata. Never print custom scripts, invitation links or raw responses.
const flags = z.record(z.string(), z.boolean().optional());
const portalMetadata = z.object({
  settings: z.object({
    name: z.string().nullish(), language: z.string().nullish(), greetingMessage: z.string().nullish(),
    disableBranding: z.boolean().nullish(), customCode: z.string().nullish(),
    access: z.object({ portal: flags.nullish() }).nullish(),
    aiAssistantSettings: z.object({ availability: flags.nullish() }).nullish(),
  }).nullish(),
  createdAt: z.number().optional(), lastPublishedAt: z.number().nullish(),
}).loose();
const date = (seconds?: number | null) => seconds ? new Date(seconds * 1000).toLocaleString() : "N/A";

async function main() {
  await loadEnvironment();
  const profileArg = process.argv.find((a) => a.startsWith("--profile="));
  const profile = profileArg ? profileArg.split("=")[1] : "default";

  console.log(`=== FuseBase Client Hub & Portal Inspector [Profile: ${profile}] ===\n`);

  const client = await clientProvider(true)(profile);

  // 1. Check Portal Feature Availability & Quota
  console.log("--- Checking Portal Availability ---");
  try {
    const avail = await client.checkPortalAvailability();
    console.log(`✅ Portal feature available: ${avail}`);
  } catch (err) {
    console.log(`⚠️  Could not verify portal quota: ${publicErrorMessage(err)}`);
  }

  // 2. Query Workspaces
  console.log("\n--- Discovering Workspaces ---");
  try {
    const workspaces = await client.listWorkspaces();
    console.log(`✅ Found ${workspaces.length} workspace(s):`);
    for (const ws of workspaces) {
      console.log(`   - [${ws.workspaceId}] "${ws.title}" (Org: ${ws.orgId})`);
    }
  } catch (err) {
    console.error(`❌ Failed to list workspaces: ${publicErrorMessage(err)}`);
  }

  // 3. Query All Client Portals
  console.log("\n--- Querying Client Portals ---");
  try {
    const portals = await client.listPortals();
    console.log(`✅ Found ${portals.length} active portal(s):\n`);

    for (const data of portals) {
      const p = portalMetadata.parse(data);
      console.log(`================================================================`);
      console.log(`Portal ID:      ${p.id} (Global: ${p.globalId})`);
      console.log(`Workspace ID:   ${p.workspaceId}`);
      console.log(`Name:           ${p.settings?.name || "(Unnamed)"}`);
      console.log(`Domain:         https://${p.domain}`);
      console.log(`CNAME Value:    ${p.cnameValue || "None"}`);
      console.log(`CNAME Status:   ${p.cnameStatus || "N/A"}`);
      console.log(`Status:         ${p.status}`);
      console.log(`Created At:     ${date(p.createdAt)}`);
      console.log(`Last Published: ${date(p.lastPublishedAt)}`);
      console.log(`Language:       ${p.settings?.language || "en"}`);
      console.log(`Greeting:       "${p.settings?.greetingMessage || ""}"`);
      console.log(`Branding Off:   ${p.settings?.disableBranding ? "Yes (Whitelabeled)" : "No"}`);
      console.log(`AI Assistant:   ${p.settings?.aiAssistantSettings?.availability?.anyone ? "Public" : p.settings?.aiAssistantSettings?.availability?.loggedIn ? "Logged-in Only" : "Disabled"}`);
      
      // Access Matrix
      if (p.settings?.access?.portal) {
        const acc = p.settings.access.portal;
        console.log(`Access Rules:   Anyone: ${acc.anyone}, Clients: ${acc.clients}, Guests: ${acc.guests}, Members: ${acc.members}, Require Email: ${acc.requireClientEmail}`);
      }

      if (p.settings?.customCode) console.log(`Custom script configured (${p.settings.customCode.length} chars)`);
      console.log(`================================================================\n`);
    }
  } catch (err) {
    console.error(`❌ Failed to list portals: ${publicErrorMessage(err)}`);
  }

  // 4. Query Portal Clients
  console.log("--- Querying Portal Clients ---");
  try {
    const clients = await client.listPortalClients();
    if (Array.isArray(clients)) {
      console.log(`✅ Found ${clients.length} portal client(s):`);
      for (const c of clients) {
        console.log(`   - ${c.name || c.email || c.id} (Role: ${c.role || c.userRole || "client"})`);
      }
    } else {
      throw new Error("Unrecognized portal client listing.");
    }
  } catch (err) {
    console.log(`⚠️  Could not retrieve clients: ${publicErrorMessage(err)}`);
  }

  console.log("\n=== Inspection Complete ===");
}

main().catch(error => {
  console.error(publicErrorMessage(error));
  process.exitCode = 1;
});
