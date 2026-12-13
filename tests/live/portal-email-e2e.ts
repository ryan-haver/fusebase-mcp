import { portalApi } from "./lib/portal-api.js";
import { dirname, resolve } from "node:path";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { atomicWrite } from "../../src/runtime-data.js";
import { journalPath } from "./lib/fixture-journal.js";
import { assert, runSuite } from "./lib/harness.js";
import { runPortalFixture, cleanupPortalFixture } from "./lib/portal-fixture.js";

runSuite("Disposable portal email lifecycle", async () => {
  const recovery = process.argv.find(arg => arg.startsWith("--recover="))?.slice(10);
  assert(Boolean(recovery) || (process.argv.includes("--send-email") && process.env.FUSEBASE_TEST_SEND_EMAIL === "1"), "explicit email opt-in required");
  const email = process.env.FUSEBASE_TEST_INVITE_EMAIL;
  assert(Boolean(recovery || email), "set the designated test email");
  const { api, orgId } = portalApi();
  if (recovery) {
    const state = z.object({
      marker: z.string().regex(/^QA-[a-f0-9-]{36}$/),
      email: z.string().email().optional(),
      orgId: z.string().min(1),
      startedAt: z.string().datetime(),
      workspaceId: z.string().min(1).optional(),
      workspaceCreateStarted: z.boolean().optional(),
      portalCreateStarted: z.boolean().optional(),
      portalId: z.string().min(1).optional(),
      memberId: z.number().int().positive().optional(),
      inviteStarted: z.boolean().optional(),
      complete: z.boolean().optional(),
    }).parse(JSON.parse(readFileSync(resolve(recovery), "utf8")));
    assert(!state.inviteStarted || Boolean(state.email), "invitation recovery requires the original address");
    assert(state.orgId === orgId, "recovery journal identity matches this organization");
    if (!state.complete) await cleanupPortalFixture(api, state, () => atomicWrite(resolve(recovery), JSON.stringify(state, null, 2)));
  } else {
    await runPortalFixture(api, email!, orgId, resolve(dirname(journalPath()), "portal.json"));
    assert(true, "portal, membership, and link cleanup verified; delivery and browser activation need separate evidence");
  }
});
