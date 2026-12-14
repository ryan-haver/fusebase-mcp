# Testing and validation

Local validation gates are available in `.githooks/`; they apply only when installed and can be bypassed.
CI independently checks pull requests and master pushes. Install hooks once per clone:

```bash
npm run hooks:install   # git config core.hooksPath .githooks
```

| When | What runs | Time |
| --- | --- | --- |
| Every commit (`pre-commit`) | Offline checks: typecheck, lint, build, unit tests, tool/README audit | ~1 min |
| Every push (`pre-push`) | Offline checks, then the seven standard live stages against the sandbox workspace, with write verification and a leftover sweep | ~6 min, one 1Password approval |
| Every pull request (CI) | Offline + packed install on Linux Node 22.19.0/24/26 and Windows 22.19.0; dashboard, container, audits and secret scan | ~1 min |

`git push --no-verify` bypasses the gate. Don't use it for normal work.

## Native inline table attachment example

The MCP rejects populated attachment cells before writing. To implement the native encoding, use a disposable, private QA workspace and a classic page created in the FuseBase editor. Include a short text column, an Attachment column, one empty cell, and one cell with a tiny synthetic text file. Record the expected filename, byte count and SHA-256. Keep the test independent of organization files, public uploads and production pages.

Capture the table structure before and after attaching the file in the editor. Retain only a sanitized fixture with the table, columns, row order, cell types, child references and file metadata. Replace identifiers consistently and omit account data, signed URLs, authentication material and binary uploads. A screenshot or Markdown export cannot show the native Yjs relationships.

Before lifting the guard, prove that encoding and decoding preserve the file reference, text and empty cells. In a fresh editor session, verify that the file opens, the downloaded digest matches, and an unrelated edit does not remove it. Check the same behavior for a nested table. Remove the QA workspace and check that it is absent. Never use a production page as a replacement test.

## Offline checks

```bash
npm run test:offline
npm run test:guides                 # existing download and index, no credentials or network access
npm run test:package -- --legacy-sdk   # clean install and separate v1.32.2 consumer, requires registry access
npm run test:conformance             # isolated official protocol scenarios, requires registry access
npm run test:providers               # loopback OAuth and OTLP, requires registry access
npm run test:explorer                # needs Playwright Chromium, installed by npm run setup:browser
```

Run `npm run guides:fetch` after building to download the public help center once. Set `FUSEBASE_GUIDES_DIR` consistently for a custom location. The optional `test:guides` check compares the downloaded index with the files on disk. It starts the built server over stdio in both protocol modes, verifies completion and exact article lookups, and compares every resource and paginated read with its source file. It never refreshes the cache.

For [MCP v2](MCP-V2.md), the default unit client negotiates `2026-07-28`. After building, run `FUSEBASE_TEST_PROTOCOL=legacy npx vitest run` on POSIX or set `$env:FUSEBASE_TEST_PROTOCOL='legacy'` before `npx vitest run` on PowerShell to repeat the shared tests with 2025 negotiation. Protocol-specific tests always exercise their target revision. The CI minimum-Node Linux job runs both. The separate `--legacy-sdk` package check drives the packed server from an isolated SDK 1.32.2 client over stdio, sessionful and stateless HTTP, and legacy SSE. The v1 package never ships with this project.

The [MCP conformance runner](https://github.com/modelcontextprotocol/conformance) checks catalogs and wire schemas for `2026-07-28`, `2025-11-25` and `2025-06-18`. It covers initialization, caching, missing resources, headers and concurrent POST requests where applicable. Session lifecycle checks also cover `2025-03-26`. A permitted JSON response to a concurrent modern request is reported separately from the pass count. It uses a separate installation of the pinned alpha runner with a loopback-only server and an offline client provider. Scenarios that require the reference implementation's sample tools and resources are out of scope. The resulting report covers only the named scenarios. Reports and the temporary install go under `FUSEBASE_TEST_ARTIFACT_DIR` or `scratch/`.

The optional `test:providers` command runs after a clean install of [pinned fixtures](../tests/providers/package.json) in `FUSEBASE_TEST_ARTIFACT_DIR` or `scratch/`. The fixtures get separate processes, a private data directory and no workspace credentials. The in-memory adapter warning from the [test issuer](https://github.com/panva/node-oidc-provider) is expected. Neither service listens beyond loopback.

- **OAuth** uses an ephemeral HTTPS issuer, signing keys and the SDK's client-credentials provider. It checks discovery, key caching, a read-only grant, a scope challenge before a write, automatic scope escalation, exactly one simulated write per authorized request, and an earlier HTTP client. Certificate trust changes stay in the test process.
- **Telemetry** uses the [OpenTelemetry HTTP exporters](https://opentelemetry.io/docs/languages/js/exporters/) with a local receiver and simulated gateway. It checks opt-out, both span kinds, both duration histograms and omission of test arguments and bearer values. The SDK uses the 1.9 API line. Keep exporter peer dependencies compatible when updating the separate lockfile.

The offline tests include `mcp-events`, `mcp-tasks`, `mcp-input`, `mcp-http-features`, `oauth` and `http-server`. The OAuth suite generates short-lived signing keys in memory. It checks challenges against both HTTP revisions, caller isolation and renewals without contacting an identity provider. The Events suite uses fake page and view snapshots, including cursor gaps and cancellation. For managed deployments, verify the actual issuer, key rotation and client grant flow separately before rollout.

The explorer test uses sandboxed frames and a simulated host. It checks mobile and desktop widths, themes, schema lookup, filters, paging and a host without interactive calls. It also verifies all six result views through the built server, including numeric sorting, duplicate labels, empty lists and malformed data. The browser runs offline. Task and review tests use local fixtures and assert that cancelled or invalid inputs make no upstream changes.

During development, `npm run dev` watches the server source, app code, templates and styles. Each build compiles into a fresh directory and replaces `dist` on success. Restart a running MCP server to load changes.

For distribution changes, also run [the bundle build](BUNDLES.md#build-from-source). This requires a recent npm with the `sbom` command. Each build uses its own production install. It never overwrites an earlier archive.

These checks need no FuseBase credentials. The offline runner isolates profile and guide storage,
removes inherited server settings from its child processes and skips local `.env` loading.
It runs type checking, ESLint with zero warnings, a fresh build, unit tests and the tool audit.
A compiled-server test runs the onboarding workflow through the MCP SDK against local Gate and
Dashboards fixtures. It checks protocol negotiation, page search, a simulated append, stale chunk
detection and named rows. The fixtures expose only loopback listeners. No hosted API is used.
The audit checks literal arguments in live tests without executing those tests, plus the
generated reference, version metadata and tool descriptions. Run `npm run docs:tools`
after changing the catalog. See the [review log](PLAN-review-remediation.md) for coverage.

`--offline-only` is accepted as an alias. Unknown options and conflicting offline/live flags
fail before account tests start. The combined runner runs the selected offline checks first.
A failed check or a source change prevents entry into the live stages. Subsequent live stages
still run after a live failure so cleanup can be assessed.

By default, each invocation creates a new evidence run, archived under `.cache/test-runs/` and copied to
`.cache/test-results.json`. It records selected stages, start/end, full commit, source-content hash,
dirty status, Node version, stage outcomes and counts. Partial runs never inherit old stage results.
Source changes during a run invalidate it. Dashboard data generation labels stale or incomplete
records and does not count them as current passing assertions. Cloud health requires separate live evidence.
After committing, rerun checks to bind results to the new commit before deployment.

To verify a local change while preserving the dashboard's selected run, use
`npm run test:offline -- --archive-only`. This mode writes a unique report under
`artifacts/test-runs/` or `$FUSEBASE_TEST_ARTIFACT_DIR/test-runs/`. It requires
`--offline`, which the npm script supplies. The default commit and push hooks
continue to record the latest run for the dashboard.

### Server coverage

From a clean checkout, run `npm ci --ignore-scripts` and `npm test`. The normal suite includes the unit tests and the contract and failure cases in `tests/coverage/`. Both the offline unit stage and `npm run test:coverage` use V8 instrumentation and enforce these thresholds.

| Scope | Lines | Functions | Statements | Branches |
| --- | ---: | ---: | ---: | ---: |
| All `src/**/*.ts`, including unimported files | 100% | 100% | 99.8% | 96.5% |
| `src/tools/**/*.ts` | 100% | 100% | 100% | 100% |

Open `artifacts/coverage/index.html` for a line-by-line report. The same directory contains `coverage-summary.json` and `coverage-final.json`. Set `FUSEBASE_TEST_ARTIFACT_DIR` to give each run a separate parent directory. To repeat the shared tests with legacy negotiation, run `FUSEBASE_TEST_PROTOCOL=legacy npm run test:coverage` on POSIX or set `$env:FUSEBASE_TEST_PROTOCOL='legacy'` before the command in PowerShell. Clear the variable afterward. Both runs must pass individually.

The contract tests use linked SDK transports to negotiate both revisions. They check the catalog, call all 200 tools with local fixtures and simulate dependency failures for 192 handlers. The remaining eight perform local work or use separate error paths. A covered line records execution. To verify upstream behavior, use the live stages below and check the recorded revision, exclusions, write receipts and cleanup. Browser interfaces, the dashboard, provider integration, the packaged client and protocol conformance have separate checks.

## Live suites

For the focused agent execution/scraping regression, run
`npm run test:agents -- --execute` under the same authenticated environment as the other live
suites. It creates its own QA agent, verifies saved answers and actual web retrieval against
an independent source fetch, then removes its threads and agent. Cleanup evidence is saved
in `scratch/agent-validation-*.json`. The full data suite runs it with
`FUSEBASE_TEST_WORK_AGENTS=1`; it never selects an arbitrary existing agent for execution.

```bash
op run --account <your-account>.1password.com --env-file=.env -- npx tsx scripts/test-all.ts --live-only
```

- Standard workspace checks target `FUSEBASE_WORKSPACE_ID` explicitly. They create real
  content there and remove it afterward. The separate workspace, portal email and
  account-wide checks below require their own opt-ins.
- Secrets come from 1Password (see [1PASSWORD.md](1PASSWORD.md)). Run everything under one `op run`.
- The full live suites require a dedicated, unfiltered local sandbox and access to workstation-only
  tools. Run `npm run guides:fetch` once to populate the local help articles used by the guide
  resource and search checks. Run `npm run build` before `npm run test:live` or any individual live suite. The harness
  checks `fusebase://status` for a matching version and compatible policy before creating fixtures.
  For focused tests compatible with the HTTP policy, use `FUSEBASE_MCP_URL` and `MCP_AUTH_TOKEN`.
  Keep the default restrictions on shared HTTP servers.
- Only one live run at a time: two runs in the same sandbox interfere, so a second run is
  refused while one is in progress.

To rerun failed stages without repeating unrelated mutations, add one or more exact names,
for example `--stage="Database engine" --stage="Leftover sweep"`. Results are still recorded
per stage. Include the cleanup sweep when rerunning any mutating stage.

`npm run test:automation` runs the focused automation lifecycle through the built MCP server.
It creates a disposable QA flow using FuseBase's manual trigger, adds and updates a code action,
publishes it, and invokes both trigger tools. Each invocation must produce a distinct completed
run whose step output contains the unique fixture ID and the expected calculation (`21 * 2 = 42`).
It then disables/deletes the flow and verifies that both the flow and its runs are absent.
The broad data-validation suite uses the same execution checks by default. FuseBase's manual trigger emits
an empty event; this test does not establish arbitrary webhook-payload forwarding.
Run it under `op run` with the same sandbox configuration, separately from other live suites.
Use an authorized QA runner and a disposable Activepieces project with the manual trigger
and code pieces installed. The project needs permission to create, edit, publish, run,
inspect execution history, disable and delete test flows. Both trigger tools use the
FuseBase automation service. The compatibility name `fusebase_work_trigger_n8n` does
not require a separate n8n account. Keep read-only checks separate from any run that
verifies mutations.

`npm run test:account -- --preferences --refresh-auth` explicitly tests the remaining
account-wide operations. The preference check reads the original value, flips it, verifies it,
and restores/verifies the original value in a `finally` block. The refresh check allows up to
seven minutes for browser authentication, then starts a new MCP process and verifies fresh
cookie metadata plus an authenticated read of the intended sandbox through a cookie-only
endpoint. Either flag can be run separately. These checks require 1Password access and may
require a browser login; a prepared test is not counted as a successful live verification.

The `fusebase_cli_init` wrapper passes `--yes --skip-git` and allows five minutes for setup.
This makes fixture initialization noninteractive without initializing or syncing a Git remote.
Initialization creates a remote product. Before testing, verify the product removal route and
your ability to revoke automatically provisioned tokens. See the
[official CLI smoke tests](https://github.com/fusebase-dev/fusebase-cli/blob/main/test/e2e/README.md).
Record the before-state, generate a unique product name and reconcile the org, product and
app IDs against independent reads. Deploy only that app with `skipStoreProvision: true`.
If the CLI times out, check the deployment status and logs before retrying. Remove only the
test product and its newly issued tokens, then check the product list, exact app lookup,
public hostname and token list. Never run this lifecycle against the real status dashboard.

The data-validation suite also tests secret declarations and sidecar add/list/remove through
the installed official CLI in a disposable `scratch/cli-validation-*` project. These checks
do not deploy containers or register secret values. Hosted deployment, initialization, app
permission updates and remote logs require a separately designated sandbox app.

Some checks need additional fixtures or explicit opt-ins:

| Variable | Scope |
| --- | --- |
| `FUSEBASE_TEST_AUTOMATIONS=read-only` | Keep organization-wide ActivePieces checks read-only during standard runs. The runner reports skipped fixture and execution checks. The focused automation stage requires write access. |
| `FUSEBASE_TEST_MCP_EXTENSIONS=1` | Start an independent read-only stdio client for the sandbox page lifecycle. Verify progress and task completion, then compare the task and page event hashes with the fresh HTML resource. Allow an extra 30 seconds for the advertised poll interval. Use separately from token comparison. |
| `FUSEBASE_TEST_DISPOSABLE_WORKSPACE=1` | Create a separate workspace and invite-only portal. Verify favorites, tags, copies, Trash, private attachment reuse, page sharing, menus and draft blocks. Remove the temporary portal and workspace. No invitation or draft publication. Requires local hybrid auth and organization administration rights. |
| `FUSEBASE_TEST_NATIVE_MARKDOWN=1` | Allow the [Native Markdown stage](#native-markdown) to create and remove an isolated workspace. Requires an existing Gate connection with both Markdown grants and an administrator web session. |
| `FUSEBASE_TEST_MARKDOWN_ATTACHMENT=1` | Also test native attachment reuse in that stage. Upload a synthetic marker to a private classic page through the web session. No public upload. |
| `FUSEBASE_TEST_FOLDER_FILE_ID` and `FUSEBASE_TEST_FOLDER_FILE_SHA256` | Read one designated standalone file from the sandbox. Use a synthetic file of at most 10 MiB and the original 64-digit SHA-256 hex digest. Set `FUSEBASE_TEST_FOLDER_ID` for a subfolder (default `default`). The test checks the listing, size and downloaded bytes. A page attachment cannot serve as this fixture. |
| `FUSEBASE_TEST_PUBLISH_PORTAL=1` | Enable portal sharing on a new QA page in the existing sandbox, check its portal records and available blocks, then delete the page. Only enable this on a designated test portal. |
| `FUSEBASE_TEST_ISSUE_TOKEN=1` | Issue a one-hour organization token with `notes.read`, verify its metadata, revoke it and confirm revocation. Otherwise, token listing, catalog and identity checks still run. |
| `FUSEBASE_TEST_CREATE_SQL_STORE=1` | Create the reusable `qa-val-store` if absent. Tests use only its `dev` stage and delete each run's rows; the store and migration table persist. |
| `FUSEBASE_TEST_SEND_EMAIL=1` and `FUSEBASE_TEST_INVITE_EMAIL` | Permit the focused email stage to send a restricted client invitation and sign-in link to the designated address. This changes membership temporarily. Confirm delivery and link activation separately. |
| `FUSEBASE_TEST_ACCOUNT_PREFERENCES=1` | Flip and restore the account-wide sidebar preference. |
| `FUSEBASE_TEST_WORK_AGENTS=1` | Create an isolated QA agent; verify execution, continuation, saved answers, actual web scraping and source text; delete its threads and agent afterward. |
| `FUSEBASE_TEST_REFRESH_AUTH=1` | Launch browser authentication and replace the cached cookie. |

Absent fixtures are reported as skips, never passes. An authenticated session's cookie-age
warning is accepted, but Gate/workspace connectivity errors still fail validation.

SQL setup uses discovery to initialize only the test store's `dev` stage and preview migration
status. The authorized QA migration and run-scoped cleanup pass `confirm: true` explicitly;
Gate requires confirmation even for a migration dry run. The named wrappers default it to false.

### Every write is proven by a fresh read

A write's own response (an id, "created", "updated") is **not** proof that FuseBase stored the
data. The harness (`tests/live/lib/harness.ts`) records every successful call to a tool in
`WRITE_TOOLS`. At the end of a suite, any write that wasn't proven **fails the suite**, and the
report lists each one with the file and line that made it.

Prove a write straight after making it:

```ts
const page = await callTool(client, "create_page", { workspaceId, title, markdown: "# Hello" });

await verifyWrite("create_page", "title and content stored", async () => {
  const meta = await callTool(client, "get_page", { workspaceId, pageId: page.id });
  assertEqual(meta.title, title, "stored title");
  const md = await callTool(client, "get_page_content", { workspaceId, pageId: page.id, format: "markdown" });
  assertIncludes(md, "# Hello", "stored content");
});
```

- The check must make at least one **read** call and assert the **specific values written**,
  not just that something exists. It is retried for up to 15 s, because FuseBase can take a
  moment to reflect a write.
- Read through a different path than the write where one exists. For example, content written
  over the Y.js WebSocket is read back from the server's copy of the document.
- **Deletes** are proven by a read showing the item is gone.
- **Several writes** of the same tool can be proven together with `{ count: n }`, provided the
  check covers all of them.
- `noReadBack(tool, reason)` exempts a write that no available tool can observe. Give a
  specific reason; exemptions are listed in every report.
- Calls that fail (for example negative tests that expect an error) claim no write and need no
  proof.
- Deletes in cleanup blocks run inside `duringCleanup()`. The leftover sweep proves them.
- `LIVE_VERIFY_WRITES=report` lists unproven writes without failing, for auditing a suite. The
  gate always enforces.

### Leftover sweep

The last live stage (`tests/live/sweep-sandbox.ts`) reads FuseBase directly. It reports
potential leftovers and historical candidates. Cleanup requires a matching workspace,
organization and journal with exact owned IDs. Uncertain mutations block cleanup until
reconciled. A similar name or a creation time alone never authorizes deletion.

```bash
# Set LIVE_FIXTURE_JOURNAL to the original run's fixtures.jsonl and supply the run start time.
npx tsx tests/live/sweep-sandbox.ts --since=2026-12-12T10:00:00Z
# Only after reviewing the journal and the report, remove confirmed owned fixtures.
npx tsx tests/live/sweep-sandbox.ts --since=2026-12-12T10:00:00Z --clean
```

## Token-only coverage

Measures which tools work with only the Gate and Dashboards tokens (no session cookie). With `LIVE_TOKEN_COVERAGE=1`, each suite client gets a twin server with an empty data folder and no cookie:

- Remote calls go to the twin first. Failed reads may use the regular server. A failed mutation stops that operation and stays in the journal for reconciliation. The runner never replays it on the regular server.
- A twin write counts as working only when the suite's `verifyWrite()` proves it. Reads inside `verifyWrite()` take their answer from the normal server, so a token-mode read gap can't fake a proof.
- Local tools (CLI, profiles, guides) go to the normal server only. Calls that fail in both modes aren't counted against tokens.

Use a fresh private log per run. The test runner places it next to the fixture journal by default. For a standalone suite set `LIVE_TOKEN_COVERAGE_FILE` explicitly. The fallback for standalone runs is `fusebase-token-coverage.jsonl` in the temp directory. The log can contain private diagnostic text.

```sh
# Live comparison only in an approved sandbox. Can write to the account.
LIVE_TOKEN_COVERAGE=1 LIVE_TOKEN_COVERAGE_FILE=scratch/measurement-01.jsonl npx tsx tests/live/database-e2e.ts
# Offline report from the recorded observations.
npm run coverage:tokens -- scratch/measurement-01.jsonl --markdown scratch/measurement-01.md
```

The report uses the supplied JSONL path, then `LIVE_TOKEN_COVERAGE_FILE`, then the standalone fallback. Choose a new Markdown path. Existing reports are preserved. Published rows omit error text, record contents and caller paths. A failed request alone cannot establish which credential is needed. The report excludes unverified writes and cleanup pending a separate sweep from its working count. It checks source and run identity where recorded. Keep the original private log and the cleanup evidence together.

## Writing a new live test

1. Give everything you create a test-style name (containing `Test`, `QA`, `E2E`…) and a timestamp.
2. Prove every write with `verifyWrite` straight after it.
3. Delete what you created in a `finally` block, inside `duringCleanup()`.
4. Run the suite once with `LIVE_VERIFY_WRITES=report` to check nothing is unproven.

## Focused stages and fixture recovery

Use `npm run test:all -- --stage="Focused automation"` (or `Account preferences`,
`Authentication refresh`, `Agent execution`, `Portal email lifecycle`, `Native Markdown`) to record focused evidence.
To exercise portal writes without email, enable `FUSEBASE_TEST_DISPOSABLE_WORKSPACE=1`
for **Live data validation**. Leave both the shared portal and email options off. Use a
local hybrid connection with token comparison disabled. The suite keeps a separate
`workspace-fixtures.jsonl` next to the main fixture journal. It verifies page IDs and
the workspace marker before moving a copy to Trash. It checks both private attachments
against the original bytes. A portal menu can stay empty even when the sharing flag is set.
The draft check verifies the matching block and confirms the underlying note stays private.

If interrupted, retain the run directory. Review `workspace.json` for the isolated workflow
or `portal.json` for the email stage. Both support the recovery command below with the
same organization configured. Stop if the workspace title, domain or IDs have changed.

Email also requires `FUSEBASE_TEST_SEND_EMAIL=1` and `FUSEBASE_TEST_INVITE_EMAIL`; it refuses an existing
organization member, creates a disposable workspace/portal, verifies invitation and link issuance,
and revokes links/removes access/deletes the fixture in cleanup. API success does not prove inbox
delivery or browser activation. Use `npx tsx tests/live/portal-email-e2e.ts --recover=<journal>` for cleanup only.

Each standard live run journals mutations before sending under `scratch/live-runs/<run-id>/`.
An uncertain write is never retried with another credential. Inspect its request IDs and fresh upstream
state before appending an explicit reconciled event. Never delete resources based on a QA-like name.
`LIVE_FIXTURE_JOURNAL=<journal> npm run test:sweep -- --clean` deletes only confirmed exact IDs in
that journal, then re-enumerates; incomplete listings or deletion failures fail cleanup. Journals with
unresolved attempts fail closed. Keep journals private and outside version control.

`npm run test:package` verifies a real tarball installed with production dependencies and lifecycle
scripts disabled in an isolated consumer. It exercises the CLI, stdio, argument completion, resource
templates, policy restrictions, metrics and an authenticated HTTP connection. `docker build -t fusebase-mcp:ci .` followed by
`node scripts/test-container.mjs fusebase-mcp:ci` checks container HTTP/MCP startup without credentials.
Use `--build-arg FETCH_GUIDES=1` only when a build should fetch external reference content.

### Native Markdown

Build the server and set `FUSEBASE_TEST_NATIVE_MARKDOWN=1` in the test environment.
Run `npm run test:all -- --stage="Native Markdown" --stage="Leftover sweep"` with the
same sandbox settings as the other stages. This stage runs only when selected explicitly.
It never requests a token, creates a portal or sends an invitation. Use local stdio
without token comparison. A working web session must be able to remove the workspace.

Before creating a workspace, the stage checks the organization, both `notes.markdown.read`
and `notes.markdown.write`, and the four required operations in the Gate catalog.
Missing access fails the selected stage before setup. After each edit it verifies
the tool's content hash and compares the text and revision with the native resource.
The opt-in covers two replacements on the new synthetic page. It verifies the local
preview against each exact draft, target and revision before sending `confirm: true`.
The first uses the original revision and a stale marker. Gate must reject it, and
a fresh read must match the appended draft. The second uses the current revision
and a reconciled draft. The suite checks the new revision and the complete text.

Enable `FUSEBASE_TEST_MARKDOWN_ATTACHMENT=1` to require `addWorkspaceMarkdownNoteAttachment`
as well. The test copies a private stored file reference into the native page, then
checks the new revision, file ID, bytes and SHA-256. If interrupted, preserve
`markdown-fixtures.jsonl` and `markdown-workspace.json` in the run directory.
Review the workspace marker and IDs, then use the same cleanup-only command
as the portal test with `--recover=<path-to-markdown-workspace.json>`.

### Recovery verification details

Task searches paginate over mixed task/list/board ranges. Follow the returned `nextOffset`, not
`tasks.length`; a short task array does not prove the last page. The sweep shares this range-aware
collector. SQL insert fixtures journal the exact dev-store/table/row/run identities before sending;
recovery verifies the stored row's run identity before deleting it with bound parameters. The reusable
QA SQL store is retained, while its run-owned rows must be absent.

An explicit HTTP 404/410 from a recorded read can prove deletion through `confirmNotFound`.
Caught timeouts, 403/500 responses and generic “not found” strings do not count as proof.
Portal recovery looks up the exact workspace directly because portal workspaces may be absent from
the normal list. Membership guards use epoch seconds. Failed revocation or membership removal
keeps the workspace/portal available for recovery, and execution errors are retained alongside cleanup errors.
A lost workspace-creation response followed by an empty listing remains unresolved; retry recovery
when visibility returns. An empty list alone must not mark an uncertain creation as cleaned up.

Dirty-source runs are labelled `working-tree`; they never appear as committed release passes.
The container smoke also tests encrypted credentials, cache, logging and downloads against a read-only
installation with a separate writable data directory.


### Status dashboard and release checks

Follow the [dashboard guide](DASHBOARD.md) to install, build, test or publish the visitor app.
The local Chromium suite exercises synthetic current, uncommitted, stale, missing, partial,
failed and offline-only runs, failed or stale cleanup and a run with no assertion counts.
Separate checks use the production bundle for navigation, catalog filters, downloads, keyboard
controls, accessibility, desktop and phone layouts, light and dark mode, and embedding.
It makes no account requests. Screenshots go under `FUSEBASE_TEST_ARTIFACT_DIR/dashboard-browser/`
or ignored `scratch/dashboard-browser/`.

The pre-push hook runs offline and standard live checks in one runner invocation, preserving one
complete source identity rather than overwriting offline results with a second live-only record.
Deployment requires that exact clean, pushed source and passing offline stages. It builds and
checks the dashboard locally, opens Chromium before publishing, then verifies both the exact
release manifest and the rendered commit, source hash, test run and direct tool link. A 200 response from an old or broken bundle fails.
The cloud-health label stays unverified because release identity does not measure backend health.


To use host-registered temporary storage, set `FUSEBASE_TEST_ARTIFACT_DIR` before
`npm run test:package`; isolated consumer installs and their tarballs go there.
Set `FUSEBASE_LIVE_ARTIFACT_DIR` before the standard runner/pre-push hook to keep
run-specific mutation journals under an owned evidence directory. Preserve live
journals as recovery evidence. The normal `.cache` source/result ledger is unchanged.
