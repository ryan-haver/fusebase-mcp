# FuseBase MCP project dashboard

[Open the dashboard](https://fusebase-mcp.thefusebase.app/) to check the source build before choosing a client configuration. This public FuseBase app serves a static snapshot. It needs no workspace permissions, sign-in, analytics or external fonts. It makes no FuseBase or GitHub API calls at runtime. GitHub links open only when you choose them.

## Find what you need

| Question | Where to look |
| --- | --- |
| Which commit and versions am I looking at? | [Overview](https://fusebase-mcp.thefusebase.app/) shows package, installed server SDK, modern protocol, snapshot time in UTC and the exact commit. A preview build may be ahead of the latest published release. |
| What passed and what was skipped? | [Validation](https://fusebase-mcp.thefusebase.app/validation) lists selected stages. Open **Exceptions** and expand a stage. **Skipped tools** groups tools without a recorded call by the setup needed to test them. See [focused checks](LIVE-VALIDATION.md) for separate runs. Export the public results for the run ID, source identity and counts. |
| Will a tool be offered to my client? | Use [Tool catalog](https://fusebase-mcp.thefusebase.app/tools) to combine a profile with tier, connection, effect, feature and activity filters. Export the filtered set as JSON. Search with **Ctrl+K** or **Cmd+K**. |
| How do I get a specific schema? | [Open a tool](https://fusebase-mcp.thefusebase.app/tools?tool=get_page_content) and copy its lookup. Call `search_tools` on your server for the exact nested schemas and defaults. |
| Which features can I use? | [MCP features](https://fusebase-mcp.thefusebase.app/capabilities) compares the default and full tool sets by transport. Browse the actual prompts, resources, templates, skills and apps. A host also needs to support each optional feature. |
| What's new? | [Release history](https://fusebase-mcp.thefusebase.app/releases) compares archived tool names with this build and links to GitHub. [Filter to new tools](https://fusebase-mcp.thefusebase.app/tools?feature=new). |
| How do I run this build? | [Quick setup](https://fusebase-mcp.thefusebase.app/setup) gives commands for the displayed commit and generates the client configuration on your computer. Keep credentials out of the browser and search fields. |

Profiles show the server's startup policy. A connection hint means at least one documented use works over that route. Tenant permissions, input options and administrator policy can restrict it further. A combined Gate + web route needs both. See [connection details](TOKEN-ROUTES.md).

## Read the evidence

For local development, `npm run test:offline -- --archive-only` checks the working tree without replacing the selected run. See [test reports](TESTING.md#offline-checks) for the output location.

The [test runner](../scripts/test-all.ts) writes one selection to `.cache/test-results.json`. The generator reads only recognized stage names and explicitly selected fields. It excludes raw logs, skip reasons, account identifiers and fixture journals. Tool names must match the current catalog.

- Only complete runs on the exact clean revision contribute totals. A mismatched, dirty, missing or unfinished run cannot verify cleanup or contribute activity badges.
- The pass rate uses counted assertions, including executed unit tests. A stage can fail without recording a failed assertion. Read the stage outcome separately. Skips are excluded from the rate. Expected failures tracked as known gaps appear separately.
- A **Called** tool had a recorded invocation. Some tests intentionally expect a refusal. **Skipped** indicates an identified skipped check with no recorded invocation. A tool can be called by one stage and skipped by another. The named counts are deduplicated, while skip totals count individual checks. A stage with no tool-level record supplies no names.
- The cleanup indicator requires a passing **Leftover sweep** in the same current selection. An offline-only run cannot verify cleanup. Cloud health is unverified. Use `check_session_health` in your own client for connectivity.

## Develop and verify

Use the Node and npm versions supported by the root project. Start in the repository root.

```sh
npm ci --ignore-scripts
npm ci --ignore-scripts --prefix apps/client-portal-dashboard
npm ci --ignore-scripts --prefix apps/client-portal-dashboard/apps/status-dashboard
npx playwright install chromium
npm run test:offline
npm run build --prefix apps/client-portal-dashboard/apps/status-dashboard
npm run lint --prefix apps/client-portal-dashboard/apps/status-dashboard
npm run test:dashboard
```

Run `npm run dev --prefix apps/client-portal-dashboard/apps/status-dashboard` for local development. The SPA's dev, build and typecheck commands generate the snapshot automatically. Rerun `npm run dashboard:data` after a new test run. Each local snapshot refreshes `release.json` with the preview's source, run, `preview: true` and a null build ID. A deployment pins a unique build ID and checks the manifest against the rendered dashboard before publishing. Exporting a snapshot with `--output=...` leaves the app manifest untouched. Generated data and the release manifest are ignored by Git. At build time an in-memory MCP client negotiates the modern protocol with an offline server. The server's profile policies supply the exact tool lists. No workspace data is fetched.

The archived series in [dashboard-history.json](../scripts/lib/dashboard-history.json) comes from `apps/client-portal-dashboard/apps/status-dashboard/src/data/project-status.json` at the recorded tag commits. These older artifacts sometimes reported an earlier package version. Only the tool arrays are used. Release dates come from [the changelog](../CHANGELOG.md). When creating a new stable baseline, record the tag and commit, count its tools and core tools, and replace `baseline` with the sorted names from that tag's catalog. A shallow checkout may have fewer recent commits.

## Publish the existing app

After a clean push, run `npm run deploy:status` in the authenticated product checkout. This requires the exact pushed source and a complete passing selection that includes the five offline stages. Use the combined push run when you want sandbox results on the dashboard. Another offline-only run replaces the selection.

The deployment verifies the registered product, environment, app ID, path and subdomain. It checks the local bundle and configured source again, publishes just that app with store provisioning disabled, then compares the public manifest and rendered release. Chromium opens validation and a direct mobile tool link. Existing embeds use the same URL. The separate `deploy:page` command creates a new workspace page and is unnecessary for updates.

If verification fails, compare the hosted `release.json` with the tested manifest and check the displayed commit and run before retrying. A previous build may still be visible while hosting updates propagate.
