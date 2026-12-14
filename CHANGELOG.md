# Changelog

This project follows [Semantic Versioning](https://semver.org/). Each release is described in its [GitHub release](https://github.com/ryan-haver/fusebase-mcp/releases).

## 3.0.0 — 2026-12-14

This first stable 3.0 release uses the server code tested in [RC1](https://github.com/ryan-haver/fusebase-mcp/releases/tag/v3.0.0-rc.1). The [stable downloads](https://github.com/ryan-haver/fusebase-mcp/releases/tag/v3.0.0) include the refreshed setup guide, desktop extension, portable plugin, full server, checksums and dependency inventory.

### Highlights

- Choose from 200 tools, up from 177 in 2.2.0. The full local server starts with 36 core tools. The generated starter configuration and both [desktop bundles](docs/BUNDLES.md) start with 20 reads.
- Use [MCP SDK 2.5.0 features](docs/MCP-V2.md) including interactive search and results, workflow skills, background reads, change notifications and review forms. Clients can negotiate MCP `2026-07-28` or continue using earlier revisions.
- Preview [native Markdown changes](docs/CONTENT.md#native-markdown-v3) before confirming a revision. Classic page replacement stops if a table could lose an attachment.
- Set a fixed tool list for modern HTTP clients and use [OAuth scopes](docs/OPERATIONS.md#oauth-access-for-managed-clients) for managed access. Each server instance still uses a shared FuseBase identity.

### Upgrading from 2.x

1. Use Node.js 22.19 or newer. Back up configuration, encrypted profile data and the encryption key together. Keep your existing deployment available until you have checked the upgrade.
2. Review [HTTP and profile defaults](docs/OPERATIONS.md) and choose the permitted tools at startup. Removing `--starter` allows writes under the default local policy.
3. Run `fusebase-mcp --starter --doctor` locally, then call `check_session_health` from the client. Test reads and edits in a sandbox before switching users. Pin the digest in the release notes for repeatable Docker deployments.

## 3.0.0-rc.1 — 2026-12-14

This is the first release candidate for FuseBase MCP 3.0. The full server offers 200 tools and starts with 36. The desktop extension and portable plugin start with 20 read tools. Choose a [bundle](docs/BUNDLES.md) or build from the tagged source with Node.js 22.19 or newer.

### RC1 upgrade notes

- Review the [HTTP and profile defaults](docs/OPERATIONS.md) before updating a shared server. Use `search_tools` to check which tools are available. Newer clients can negotiate MCP `2026-07-28` and older clients can continue using `2025-11-25`.
- Back up your local configuration and encrypted profile data together. Test page edits in a sandbox first. Classic page replacement stops when an inline table may contain a file. You can still append text or use a separate file block.
- See [the verification guide](https://github.com/ryan-haver/fusebase-mcp/blob/master/docs/TESTING.md) for the difference between offline coverage and live calls. The [project dashboard](https://fusebase-mcp.thefusebase.app/validation) identifies the build behind each validation result.

### Data protection and offline checks

- Reject classic inline table writes that would discard an attachment. Keep the original table intact on append, validate merged cells and explain how to supply a native example for future support.
- Keep editor retries within their time budget and report uncertain writes without replaying them. Preserve private attachments and revision checks across supported routes.
- Preserve cached folder metadata during workspace refreshes, check guide destinations on forced downloads and give unnamed dashboard links readable labels.
- Exercise all 200 tools through local MCP clients. Enforce coverage for the whole server and every tool module in the offline suite. Use `npm run test:offline -- --archive-only` to check an unpublished change without replacing the dashboard's selected result.

## Earlier preview (3.0.0-beta.2)

### Live verification

- Preview native Markdown replacements locally before writing. Return the target, supplied revision, draft size and digest. Send Gate confirmation only after explicit approval and retain revision checks and MCP form review.
- Open cached documentation from a pasted FuseBase guide URL, resource URI or path. Prefer exact guide slugs and titles, preserve encoded filenames in resource links and keep Unicode characters intact in excerpts.
- Download the current FuseBase articles without duplicate headings and navigation. Preserve comparison tables, code samples, public media and caption links. Verify the local download with `npm run test:guides` using both protocol generations.
- Keep the configured gateway on identity failure and report which connection to check. Retry a disconnected discovery or confirmed read once within the original deadline. Do not replay writes on network errors.
- Look up required permissions by Gate operation in `fusebase_token_permission_catalog`. Preserve unknown names and public operations separately. Pass only `body.operations` to Gate.
- Recognize stale Markdown edits when Gate returns the conflict code inside an MCP error without HTTP 409. Prompt the editor to read and reconcile before trying again.
- Add compact gateway discovery, a catalog hash for pagination, and review checks for the selected gateway. Keep Gate health requests free of automatically injected organization fields.
- Guard editor reads and writes against older Yjs replicas, including delete-only revisions. Confirm edits using a separate server read and stop on uncertain outcomes.
- Report explicit Gate Markdown grants in `check_session_health`, validate file identity and integrity, and omit portal provisioning fields from metadata.
- Target a single app and environment in hosted deployments, control store provisioning and wait time, send progress, and filter runtime logs by time and container. Access reviews warn before clearing all grants or allowing visitors.
- Exercise approval forms, resource links, tool schemas, prompts, isolated workspaces and portal recovery. The [live verification report](https://github.com/ryan-haver/fusebase-mcp/blob/master/docs/LIVE-VALIDATION.md) distinguishes standard runs from focused checks.

### Project dashboard

- Rebuilt the [FuseBase MCP dashboard](https://fusebase-mcp.thefusebase.app/) around the server's own discovery responses and the recorded validation run. Compare tools with the last tagged catalog, inspect inputs and outputs, filter by client and connection, and follow links to the tested source.
- Added a read-only option for ActivePieces during live tests. The dashboard distinguishes calls from successful assertions and groups skipped tools by the setup needed to test them.

### FuseBase compatibility

- Preserve web tag details for text clients and return tag names in structured output. Support current and earlier workspace email, mention, task quota and permission responses. Organization permission reads exclude private invitations.
- Send database row IDs in FuseBase's expected format. Reject selector combinations the service ignores, check requested fields and rows, and page unpaginated bypass results locally. Use `cacheStrategy: "reset"` for fresh filtered or sorted reads.
- Verify negotiated capabilities, templates, prompts and tool outputs against the running server. Creating a temporary organization token and publishing a test portal each require explicit opt-in. See [Live testing](https://github.com/ryan-haver/fusebase-mcp/blob/master/docs/TESTING.md).
- Updated the WebSocket client and build dependencies. Guide downloads now use the HTML parser directly for article content and navigation links.

### MCP v2

- Moved the server and both upstream clients from SDK 1.32.2 to the split SDK 2.x packages. The server negotiates `2026-07-28` and supports earlier clients. See [MCP v2 features](docs/MCP-V2.md).
- Modern HTTP uses a fixed catalog on every POST. Set `FUSEBASE_TOOLS=all` or an explicit allowlist before launch for extended tools. Stdio and earlier HTTP sessions retain tier changes where policy permits. `MCP_TRUSTED_LOCAL_CLIENT` applies only to earlier sessions.
- Added private cache hints, per-connection feature diagnostics, strict input validation, structured output schemas for all 200 tools, and optional resource links and ID completions. The generated reference now lists required outputs. Variable API responses use stable named fields in structured content.
- Added a bundled tool explorer, sortable database and page results, row and task resources, workflow skills, reviewed high-impact actions, interactive search and short-lived background reads with cancellation, polling and subscriptions. New settings are documented in [operations](docs/OPERATIONS.md).
- Added optional OAuth resource-server support with read and write scopes, caller-bound continuations and explicit discovery flags for managed clients. Shared-token deployments keep their existing policy.
- Added optional HTTP Server Cards and client-driven Events polling for page and view-schema changes. Neither starts an upstream subscription.
- Added opt-in OpenTelemetry, content version routing headers, input audit counters and resource change notifications. Gateway transport failures preserve ambiguous write outcomes for callers to check.
- Added client compatibility tests for the original SDK, modern wire requests, isolated production installs, packaged workflows and offline rendering for both apps. Development builds now watch the UI and preserve the last successful build when compilation fails.
- Web API requests to the same host start at least 200 ms apart, including retries and automation sign-in. Cancelling a queued call releases its place immediately.
- Reduced repeated work and allocation in long Markdown runs and preserved Unicode characters at chunk boundaries.

## Earlier preview (3.0.0-beta.1)

### Upgrade notes

- The server checks gateway identities even when a tenant is already configured. Resolve conflicting organization IDs before using that profile. A dedicated Gate token takes precedence over the unified fallback for tenant requests.
- Top-level tool arguments now reject unknown names. Use `search_tools` with the exact name to inspect a tool's schema. Conflicting ID aliases and ambiguous database or column names stop the operation.
- Gate-only classic page creation and appends now format Markdown through the HTML importer. Use `gateFormat: "text"` for literal input. See [page content](docs/CONTENT.md).
- `list_databases` uses the dashboard service for all readable tables. `customEntities` is accepted for compatibility and no longer triggers HTML probes. Database operations check the profile's organization.
- **HTTP defaults changed.** The listener pins one profile and excludes local CLI, browser refresh, token management, unrestricted direct calls, portal invitations, magic links, `attach_gate_file` and disk saves. Review [operations](docs/OPERATIONS.md) before upgrading a shared deployment. Read-only mode also pins the profile. Allowlist and denylist policies suppress prompts and data resources.
- Disk downloads preserve existing files unless `overwrite: true` is explicit. Page replacement rejects empty content unless `allowEmpty: true` is set. Check returned IDs on partial writes and moves.
- SQL migration calls preview by default. Applying needs a Gate token, an explicit stage, `dryRun: false` and `confirm: true`. Review the [route-specific rules](docs/TOKEN-ROUTES.md).
- Use `check_version` with `checkForUpdates: true` for a remote release check. The default returns the installed version offline.

### Added

- Searchable [tool catalog](docs/TOOLS.md), exact schema lookup, focused tool selection and structured results. Generate a 20-tool read-only launch configuration with `--client-config json|codex|vscode|opencode` or use `--starter` directly. New CLI diagnostics include `--doctor`, `--list-tools`, `--json`, `--help` and `--version`.
- Page search, Unicode-aware chunks and hashes, Gate folder files, page copying, favorites, tags and recoverable Trash. Native Markdown v3 is conditional on upstream availability.
- Portal draft staging, Gate attachments with separate consent for new public uploads, isolated SQL counts, revision history and confirmed checkpoints.
- Chunked guides and CSV exports, local prompt and guide completions, native Markdown resources and revision metadata.
- Targeted database reads, dashboard-wide row IDs, saved filters and sorting, guarded schema edits, generated row UUIDs and batch creation receipts. CSV headers support quoted fields. Swarm task handoffs write status, role and audit changes together.
- Token routes for group membership and workspace role reviews, directory and portal reads, draft block inspection, Dashboards tables, views, rows and relations, plus isolated store inspection and migration status.
- Backpressure, metrics, capacity and shutdown handling, metadata-only audit events, cancellation and progress support. Optional stateless HTTP supports replicas without session affinity using a fixed profile and tool policy.
- A read-only Agent Plugins package, a configurable desktop MCP bundle and updated OpenCode V2 setup. The shared project files now respect the default core tier.
- Production tarball checks and generated tool documentation, plus local guide search with pagination and opt-in downloads.

### Fixed

- Corrected upstream initialization, streamed responses, independent routing and error handling. Unconfirmed writes require verification before retrying.
- Protected concurrent editor changes, validated block input before creating pages, and added expected content and schema hashes for guarded edits.
- Bounded network and attachment reads, added checksums and staged file saves, and corrected CLI and cached credential paths.

## 2.2.0 — 2026-11-08

API/CLI compatibility updates, safer authentication and sandbox validation, reproducible packaging,
and source-verified dashboard releases. Includes all changes since v2.1.0.

**Upgrade notes:** Node.js 22.19 or later is required. Browser binaries and reference guides are
explicit opt-ins (`npm run setup:browser`, `npm run guides:fetch` in a source checkout). Named
profiles must supply their own credentials; they no longer inherit default-account authority.
Token-only coverage remains partial; cookie/hybrid mode is needed for unsupported operations.


- Addressed REV-01: named profiles no longer inherit default cookies or tokens, including a missing gateway token. Missing credentials and known tenant mismatches fail before requests; the default profile keeps environment precedence.
- Addressed REV-02: shared bounded error redaction now covers REST exception fields, Gate diagnostics, MCP handler failures, CLI failure output, and transport/client logs. Diagnostic URLs omit credentials, queries, and fragments; successful API payloads remain intact.
- Remediation validation: the November 4 working-tree run passed all 17 selected stages and 1,783 live assertions. The subsequent cleanup fix passes 540 unit tests and a fresh portal/sweep run. Windows/Linux Node 22.19, package and container checks pass; dashboard browser checks and remote CI/release gates are now enforced.

- Dashboard validation totals, pass rates, failed-check counts, cleanup status and guide counts now come from generated results instead of fixed display strings.

- Added live Gate/Dashboards operation discovery, schema selection and required domain guidance. Direct calls can disable legacy scope injection; discovery errors are no longer hidden as empty catalogs.
- Updated official CLI integration for update previews/application, named environments, access principals and additive Gate permission sync. Obsolete build flags fail before changing an app. Initialization is noninteractive and avoids implicit Git synchronization; Windows child processes stay hidden.
- Updated dependencies and managed FuseBase guidance, including MCP SDK 1.32.2, Gate SDK 2.17.5, Dashboards SDK 1.34.10-sdk.2, Vite 8.3.5, TypeScript 6.0.3 and ESLint 10.14.0. Node 22.19 is the supported minimum. Patched minimatch overrides resolve the audited vulnerability without downgrading ESLint.
- Updated the tool catalog to 177 tools (34 core / 143 extended). Tier changes work in both directions, emit one notification and prevent calls to disabled tools. All tools expose effect annotations; CRM prompt counts validate positive integer strings.
- Updated guide discovery for flat article URLs. The current CLI secret-list wrapper reads only local key/description declarations, never values; documentation distinguishes declaration from platform registration.
- Fixed stale Unsorted-folder listings after page moves and table creation to produce an independent dashboard/schema/default view under the parent database.
- Updated isolated SQL migrations to the integer-version/checksum contract, exposed explicit confirmation flags, and normalized nested SQL result envelopes.
- Added automation trigger/action configuration, publication and run-detail reads with actual step outputs. Both trigger wrappers now have live execution and cleanup proof.
- Fixed authentication-helper imports starting an extra login and printing a cookie. Unit workers now clear inherited credentials to isolate mocked gateway tests. Test-runner flags reject unknown/conflicting options before loading credentials.
- Updated portal creation and invitations to current Gate contracts. Client access must be explicit, existing non-client roles are protected, membership reads are scoped to the portal, and magic-link generation verifies membership.
- Corrected AI Assistant execution to create a thread, submit a separate message and require a completed response stream. Errors retain the thread ID. URL extraction uses a configured scraping agent; it is not a direct Firecrawl call.
- Verified hosted deployment/logs, account preference restoration and persisted authentication, portal invitation/email delivery/login, agent execution/continuation and real web retrieval. Added an isolated live agent regression with verified cleanup; scraping is included in write accounting.
- Pre-remediation validation: 468 passing unit tests, five passing offline stages, 32 focused agent assertions, 43 automation assertions and 15 account assertions. See [live validation](https://github.com/ryan-haver/fusebase-mcp/blob/master/docs/LIVE-VALIDATION.md) for scope, cleanup and remaining upstream/permission limitations.

### Review remediation

- Package a clean runtime with authentication and guide helpers; remove install-time downloads and source builds.
- Journal sandbox mutations before sending; refuse ambiguous credential fallback; clean exact owned IDs and verify deletion.
- Add an opt-in disposable portal/email lifecycle with membership protection and recoverable cleanup.
- Record per-run source identities; display stale, incomplete and uncommitted evidence explicitly; verify the deployed manifest and rendered source hash. Nine browser scenarios cover evidence states and the production bundle.
- Bound HTTP sessions and runtime logs; isolate tenant/profile caches under the configured data directory.
- Share conservative operation effects with write-proof accounting; separate expected restrictions from real failures.
- Split extended tools into domain modules and cap existing lint warnings. Expand CI to package, dashboard,
  container, minimum-runtime, dependency and secret checks. See the dated review for outstanding validation gates.


## 2.1.0 — 2026-09-25

Measured token-only coverage, fixes it found, and documentation that states only what's tested. See the [release notes](https://github.com/ryan-haver/fusebase-mcp/releases/tag/v2.1.0).

- Token-only coverage: the live harness can measure which tools work with only Gate and Dashboards tokens (`LIVE_TOKEN_COVERAGE=1`, report with `npm run coverage:tokens`). Results in [docs/TOKEN-COVERAGE.md](https://github.com/ryan-haver/fusebase-mcp/blob/master/docs/TOKEN-COVERAGE.md): 14 of 129 measured tools work without a session cookie. The README badge that claimed 100% parity now shows the measured figure.
- Fixed, found by that measurement:
  - `list_pages` ignored the folder in token mode and returned the top-level pages instead.
  - `resolve_database_alias` answered "not found" when it couldn't read the database list; it now reports the error.
  - `get_user_preferences` and `get_billing_info` returned nulls when their requests failed; they now fail when every part fails and name the parts that did.
- Two timing-sensitive unit tests no longer fail on a busy machine.
- The status dashboard's test figures now come from real runs: `test-all` records each stage's outcome and counts, and the dashboard publishes only those. The `fusebase://status` resource no longer reports made-up assertion totals, and the README's "100% verified" badge and headline claims are replaced with what the tests prove.
- Repository reorganised:
  - Live test suites moved to `tests/live/`.
  - `ENDPOINT_REFERENCE.md` moved to `docs/`.
  - Added `LICENSE` (MIT), `CONTRIBUTING.md`, `SECURITY.md` and this changelog.
- The FuseBase guides are no longer committed. They're downloaded into `.cache/guides` by `npm install` or `npm run guides:fetch`, and by the Docker build. The guide tools say how to fetch them when they're missing.
- The browser download for cookie capture is now opt-in (`npm run setup:browser`). Browser profiles live in `data/browser-profiles/`.
- The plugin manifests name the maintainer and describe the server as unofficial. `package.json` declares `license` and `engines` (Node ≥ 22.12).

## 2.0.0 — 2026-09-25

A hardening release, with every write verified against live FuseBase. See the [release notes](https://github.com/ryan-haver/fusebase-mcp/releases/tag/v2.0.0).

## 1.0.0 — 2026-09-23

First release.
