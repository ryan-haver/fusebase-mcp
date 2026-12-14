# Live validation

## December 13, 2026

**195 of 200 tool names were exercised across multiple runs**, including all 23
additions to the 177-tool catalog. A call can be a preview, a local operation or a
deliberate rejection. This count measures calls. Use the [dashboard](https://fusebase-mcp.thefusebase.app/validation)
for the exact build, stages, assertions, skips and cleanup status of one recorded run.

The local server used TypeScript SDK 2.5.0 and negotiated MCP `2026-07-28` with modern
clients. The tests also used legacy clients. Upstream negotiation and grants are separate.
[Gate and Dashboards](UPSTREAM-COMPATIBILITY.md) exposed 225 and 28 operations respectively.
The local catalog has 36 core tools and 164 additional tools. Permissions and transport
policy can reduce the catalog.

For an offline size comparison, the server replayed those operation lists with pages of
100. The default text responses totaled 90,364 UTF-8 bytes for Gate and 10,951 for
Dashboards. Compact discovery used 19,758 and 2,488 bytes respectively. Both protocol
modes preserved all names, reported schema versions and danger flags. This compares
response text only. It excludes wire framing and structured results.

### Evidence by run

| Scope | Outcome |
| --- | --- |
| Baseline [0826c1e](https://github.com/ryan-haver/fusebase-mcp/commit/0826c1efd0528aabf11c281ca2bbb4478bd4958a) on Node 26.15 | All 12 stages passed. 1,073 unit tests and 2,019 live assertions passed. The live stages called 167 unique tools and recorded 37 skips across stages. Cleanup passed. |
| Additional data checks during development | All seven selected stages passed, including 735 live assertions, 176 distinct tool calls by name and the leftover sweep. There were 24 skips. These overlap the baseline. |
| Account checks | 16 assertions passed. Read, changed and restored the sidebar preference. Refreshed sign-in and verified the saved session from a new server process. The cleanup stage passed. |
| Published preview [b496964](https://github.com/ryan-haver/fusebase-mcp/commit/b4969643f41f3237f9a2d0159dca1f506597dfa8) | All 12 stages and the leftover sweep passed. The run recorded 1,139 unit tests, 2,283 live assertions, 179 unique tool calls by name, 25 skipped checks and 21 tools only skipped. [CI](https://github.com/ryan-haver/fusebase-mcp/actions/runs/49154291092) passed all 11 jobs. |
| Published preview [901d7a7](https://github.com/ryan-haver/fusebase-mcp/commit/901d7a71fe52b921826dd122f63409e65f581033) | All 12 stages and the leftover sweep passed. The expanded run recorded 1,179 unit tests, 2,290 live assertions, 179 unique tool names called, 25 skips and 21 tools only skipped. [CI](https://github.com/ryan-haver/fusebase-mcp/actions/runs/49169949588) passed all 11 jobs. The deployed dashboard matched this run. |
| Guide update [783cb74](https://github.com/ryan-haver/fusebase-mcp/commit/783cb74b9bba329c46c10801c51b4815f28a4867) | All 12 stages passed, including the cleanup sweep. The run recorded 1,192 unit tests, 2,294 live assertions, 179 unique tool names called, 25 skips and 21 tools only skipped. Both journals closed with 150 completed mutations in total. [CI](https://github.com/ryan-haver/fusebase-mcp/actions/runs/49178288564) passed all 11 jobs. |
| Markdown confirmation [dae8901](https://github.com/ryan-haver/fusebase-mcp/commit/dae8901cb9409c5dd06dddae44389f55b249b0b0) | All 12 stages passed with 1,198 unit tests and 2,289 live assertions. This run called 179 tool names and recorded 25 skips, including 21 tools only skipped. All 150 journaled changes were resolved. The cleanup sweep and [11 CI jobs](https://github.com/ryan-haver/fusebase-mcp/actions/runs/49181124742) passed. |
| Separate native Markdown check on dae8901 | All 106 checks passed with no skips. The test verified stale rejection, replacement at the current revision, private attachment reuse, byte equality and cleanup. This focused check is separate from the published 12 stages. |
| Focused checks | Separate tests covered server features, file reuse, portal invitation, token lifecycle, a store checkpoint and a hosted app. The connected FuseBase integration also verified a disabled flow and creation and removal of an empty folder. Both existing flows retained their project, version, status and folder assignment. |

The main runs above cover 181 distinct names. Focused checks add 14,
including a standalone file download performed after the preview run.
The evidence spans the baseline and subsequent changes. Do not add the assertion counts,
treat an accepted write as a read-back, or apply a historical pass to a different commit.

### What was verified

The [offline guide check](TESTING.md#offline-checks) passed for an existing cache of
285 articles and a separate download from the [public help center](https://thefusebase.com/guides/).
The downloader found 302 articles in 21 sections. After updating the extractor, both
protocol modes reproduced all 1,345,860 bytes in 487 chunks each, and all 302 resource
reads matched the files. A separate comparison verified that the Markdown retained
media and caption links. Playback was outside the check.
These results are separate from the live tool counts.

| Area | Observations |
| --- | --- |
| [MCP v2](MCP-V2.md) | Stdio and loopback HTTP with live upstream data. Checked discovery, server card and conditional requests, progress, cancellation, guided search, declined and approved edits, typed resource links, scoped completion and notifications. All nine eligible reads were promoted to tasks. Polled results and the notification stream agreed. |
| Page consistency | Compared SHA-256 digests of the actual page, background reads and page-change events after edits. Checked stale chunks and guarded replacements. Independently checked a schema-change event. A live replica occasionally returned older content. The editor now compares clocks and deleted ranges, retries stale snapshots before editing and never retries a submitted edit on that basis. |
| Workspace data | Page and folder lifecycle, tasks, comments, block conversion, views, relations, rows, group access, development SQL, AI responses, thread continuation and web extraction with independent read-back. Copies, favorites, tags, Trash and private attachment reuse were verified in a separate workspace. Downloaded attachment bytes matched the source. |
| Standalone files | Uploaded one synthetic 37-byte text file in the editor. The connected integration supplied fresh Gate results to the built server. It listed the file, downloaded it and matched every byte and the original SHA-256. A second download with an incorrect digest failed as expected. The workspace disappeared from both listings, its detail returned 404 and no portal remained. |
| Gate permissions | The compiled permission lookup produced the strict request. The connected Gate integration resolved 230 distinct operation IDs with 29 permission names, preserved repeated inputs and flagged one unknown name. Modern and legacy clients both decoded the reply. This checked the registry without invoking the listed operations. |
| Portals | Read back the share flag in both directions and verified an unpublished draft block by list and detail. A restricted invitation and sign-in request were accepted. Independent reads verified the temporary client and two issued links. Both links were revoked. Membership, pending invitation, portal and workspace were absent after cleanup. Inbox delivery and browser activation were not confirmed. |
| Tokens and storage | Verified the exact scope and revocation of a one-hour `notes.read` token. Created one dedicated QA store and one development checkpoint with a physical snapshot. Both persist by design. |
| Hosted CLI | Initialized a disposable product with no Git remote, changed and restored owner-only app access, deployed only that app without store provisioning, and matched the build ID, frontend marker, authenticated JSON response and console logs. Unauthenticated backend access returned 401. System logs also returned service events. Revoked the four temporary tokens and removed the product. Both hostname paths and the app and product app-list lookups returned 404. The original product and token sets remained intact. |

### Limits and reliability

- Five tool names were outside the live sample. They were `create_automation_flow`,
  `update_automation_flow`, `delete_automation_flow`, `trigger_automation_flow` and
  `fusebase_work_trigger_n8n`. No flow was created, changed, run or removed.
  In-memory tests for both protocol generations checked the five adapters, write review,
  upstream failures and the rejection of same-size files with a different digest.
  These checks are excluded from the live count.
- The standard Gate identity lacked `notes.markdown.read` and `notes.markdown.write`.
  Gate rejected an attempt to request just those two permissions with HTTP 400.
  A separate owner-issued temporary key with exactly those grants exposed all five native
  operations. A focused check on 783cb74 verified creation, reads, revision and hash
  metadata, resource content and an append. Gate rejected the replacement with
  `CONFIRMATION_REQUIRED` before checking the stale revision. This check failed.
  The key was revoked, the workspace was removed and both listings returned to their
  initial state. On dae8901 the [focused Markdown stage](TESTING.md#native-markdown)
  verified both local previews. Gate rejected the confirmed stale revision and a fresh
  read showed unchanged text and revision. The approved replacement advanced the
  revision and matched the full draft. Reusing a private file kept the text intact
  and a second download matched the original bytes. The temporary key was revoked
  and the workspace removed. Fresh listings matched the original sets.
  A private file on a Markdown page uses a different representation from an
  [attachment in a classic table](TESTING.md#native-inline-table-attachment-example).
- The CLI self-update used its dry run. Sidecars and secret declarations used local
  configuration. No real secret values were provisioned. The first hosted build failed
  after the old five-minute client timeout. The replacement build used the backend port
  from the hosting environment. Check build status before retrying a timeout. Runtime
  logs lagged the successful request by several minutes.
- One protocol rerun stopped when ActivePieces sign-in returned HTTP 503. Cleanup was
  verified against the original journal after the service recovered. A separate successful
  data run rechecked read access. The failed run remains a failure.
- The SDK obtained separate reader and writer grants from an ephemeral HTTPS issuer.
  The scope challenge preceded each simulated write. A local [OpenTelemetry Collector](https://opentelemetry.io/docs/collector/troubleshooting/)
  received both client and server spans and duration histograms. With tracing disabled it
  received no MCP data. The repeatable provider suite inspects HTTP exports on loopback.
  External identity and monitoring deployments remain untested. Browser checks
  covered the explorer and dashboard, including narrow viewports. Protocol conformance
  tests cover the selected scenarios only.

For reproduction, see [Testing](TESTING.md) for stage selection, opt-ins, write verification
and recovery. Keep raw logs, recipient identities, credentials and fixture journals private.

---

## Historical report for November 3, 2026

This report summarizes tests against an explicitly configured sandbox account. Account
identifiers, recipient addresses, login links, credentials, browser state and raw responses
are deliberately excluded. Detailed run journals and screenshots stay in ignored local
storage. These results establish the tested behavior, not universal API or token coverage.

### Results

| Area | Verified behavior |
| --- | --- |
| MCP server | 177 tools, 34-tool core tier, bidirectional tier switching, one notification per change, disabled-tool enforcement, effect annotations and prompt validation. |
| Pages and databases | Content read-back, folder moves and Unsorted filtering, independent table/schema creation, rows, columns, views and relations. |
| Isolated SQL | Current migration/checksum contract, confirmation flags, result envelopes and dev-stage write/read/delete checks. The reusable QA store remains by design. |
| Automations | Both trigger wrappers executed a configured flow, returned distinct successful runs and the expected calculated output; run logs and cleanup were verified. |
| Account operations | Sidebar preference changed, read back and restored. Authentication refresh persisted a new cookie; a new server verified cookie-authenticated access. |
| Hosted CLI | Disposable product initialization, deployment, frontend/backend responses, app-access change/restoration, build logs and runtime-log correlation; remote product/app/token cleanup verified. |
| Portals | Disposable workspace and portal creation, name/theme/access read-back, explicit client access, scoped membership and protection against changing an existing owner's role. |
| Portal email and login | The recipient confirmed both native FuseBase emails and a separate test email. Invitation and generated magic links each opened the correct portal in fresh browser contexts. |
| AI agents | Exact response, same-thread continuation and independently read stored assistant answers. |
| Web extraction | A real upstream `scrape_web_page` call targeted the test URL. Extracted text matched an independent HTTP fetch and the persisted assistant answer. |

### Validation counts

- All five offline stages passed: typecheck, lint, build, unit tests and tool/README audit.
- **468 unit tests passed**, with no expected failures.
- Lint reported zero errors and 395 nonblocking warnings.
- The seven broad live stages passed across the full run and correction reruns, with
  **1,663 assertions** across assertion-reporting stages. Optional operations are reported
  as skips in individual runs; targeted follow-ups provide separate evidence below.
- Focused automation validation: **43 assertions**, no skips, nine writes proved by fresh
  reads. Both trigger paths returned the expected result.
- Focused account validation: **15 assertions**, including preference restoration and
  persisted-cookie verification.
- Focused agent validation: **32 assertions**, no skips or known gaps, all three execution
  and scraping writes proved by fresh reads. The suite creates and removes its own agent.
- The earlier token-only snapshot measured **29 of 150 remote tools** working without a
  session cookie. Later hybrid portal/agent checks do not change that tally; see
  [TOKEN-COVERAGE.md](TOKEN-COVERAGE.md).

### Cleanup

Fresh reads confirmed removal of temporary pages, tasks, tables/databases, flows, hosted
products/apps, associated Gate tokens, AI agents and their conversations. For the email
workflow, both issued links were revoked and the temporary client membership, portal and
workspace were removed. The owner's role and original test portal remained unchanged.
No global user account was deleted. The links in the test emails are intentionally invalid.

The reusable isolated SQL store and migration history remain for future dev-stage tests;
run-specific rows were removed. Some generated local fixtures remain in ignored `scratch/`
storage because local deletion was blocked. They are not release artifacts, and their
associated remote tokens were revoked. No local logs, credentials or browser state belong
in a commit.

### Limits and reliability observations

- The tested credentials lack permission for the separate Paperclip Work-agent API.
  Successful AI Assistant execution does not establish Paperclip access. Discover the
  current schema and required permissions before using that API; permissions were not
  broadened during validation.
- One repeat returned a stream rejected as malformed. Its raw body was not captured, so
  the cause remains undiagnosed. Subsequent captured runs and the final focused suite
  passed. The client rejected the incomplete result and did not automatically replay it.
- Hosted runtime logs were delayed: the correlated test marker appeared about nine minutes
  after the request. An immediate empty log result is not execution proof.
- The CLI's production installer and advertised launcher version differ; see
  [UPSTREAM-COMPATIBILITY.md](UPSTREAM-COMPATIBILITY.md).
- The expanded suite passed on the current Node runtime. Earlier tests passed on the
  supported minimum Node 22.19, but the entire expanded suite has not been repeated there.

### Repeatable checks

See [TESTING.md](TESTING.md) for credentials, sandbox selection, opt-ins and cleanup rules.
The focused agent suite is `npm run test:agents -- --execute`; the automation and account
suites have their own documented commands. Live writes must be proved by fresh reads.
Email API acceptance alone is not delivery evidence: confirm actual receipt and link access.
