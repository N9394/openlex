# Security coverage map — OpenLex (2026-12-16)

Mode: DEFENSIBILITY. Dated map of security-critical modules and whether a direct test exists.
Scope named by task: engine server.js routes, policy/guard, harness, desktop IPC/preload, add-in origin checks.
No coverage-percentage theatre. "Direct test" = a test file that imports/exercises the module's security contract (not just incidental mention).

Baseline (this clone, `ced50d3`, Node 22.23.1, Linux x86_64): sidecar `node --test test/*.test.js` = 1164 pass / 34 skipped / 0 fail; desktop electron = 147 tests, 145 pass / 2 skipped / 0 fail.

## Engine (sidecar)

| Module | Security role | Key anchors (file:line) | Direct tests | Gap / note |
|---|---|---|---|---|
| `sidecar/src/server.js` | HTTP router; pane/hub-token gate for POST /api/* and selected GETs; static pane file serving | `handle` @ `sidecar/src/server.js:377`; hub-token gate @ `:405-407`; pane/hub check @ `:461-463`; keychain/recall gate @ `:892,1039-1040`; static pane file realpath containment @ `:410-428` | `local_api_boundary.test.js`, `local_api_auth.test.js`, `api_authz.test.js`, `api_authz_config_token.test.js`, `api_authz_untested6.test.js`, `cli_hub_token.test.js`, `get_side_effects.test.js`, `request_guard.test.js` (indirect via server) | Broad route surface (1992 lines) but many authz pin tests landed (PRs pinning panel/lists/monitors/grids/harness-section/status). Remaining risk: route-by-route drift; keep adding per-route authz pins when touching routes. |
| `sidecar/src/request_guard.js` | Host/origin/DNS-rebind guard (loopback bind defence-in-depth) | `checkHost`/guard entry @ `sidecar/src/request_guard.js:192,214`; installed in server @ `sidecar/src/server.js:174` | `request_guard.test.js`, `local_api_boundary.test.js`, `api_authz*.test.js` | Direct tests exist (boundary cases pinned). |
| `sidecar/src/hub.js` | Hub token generation (0600) + constant-time `tokenOk` | `ensureToken` @ `sidecar/src/hub.js:36`; `tokenOk` @ `:48` | `hub.test.js`, `cli_hub_token.test.js`, `local_api_auth.test.js` | Direct tests exist. |
| `sidecar/src/policy.js` | Data rule / matter policy / fail-closed decisions (local/cloud) | policy module `sidecar/src/policy.js:1-229` (rule resolution/audit) | `policy.test.js`, `policy_entry_selfwrap.test.js`, `policy_privileged.test.js`, `cloud_regions.test.js`, many integration refs | Direct + regression tests exist (privileged fail-closed covered). |
| `sidecar/src/permissions.js` | Tool allow/ask/deny (incl. remember-asks decision) | `sidecar/src/permissions.js` (704 lines) | `permissions.test.js`, `tools.test.js`, `security.test.js`, route/authz tests | Direct tests exist. |
| `sidecar/src/harness.js` | Firm config load/lock/fail-closed; malformed-config handling; in-process cache | `readLayer` @ `sidecar/src/harness.js:80` (mtime+size+ctime key @ `:77-94`); fail-closed consumers in server/policy | `malformed_config.test.js`, `harness_cache.test.js` (PR #270), `file_modes.test.js`, `local_api_auth.test.js` | Direct tests exist; ctime cache invalidation covered by PR #270. |
| `sidecar/src/web/guard.js` | Web host guard / blocked-host audit | `checkHost` @ `sidecar/src/web/guard.js:192`; `checkWeb` @ `:214` | `ssrf.test.js`, `web.test.js`, `dns_pinning.test.js`, `hooks.test.js` | Direct SSRF/guard tests exist. |
| `sidecar/src/redact.js` | Redaction engine (PII/patterns) | `sidecar/src/redact.js` | `redact.test.js`, `redaction.test.js`, `redaction_v2.test.js`, `injection_redact.test.js` | Direct tests exist. |
| `sidecar/src/update.js` | Update download/verify/apply (path confinement, sha256) | `sidecar/src/update.js` (516 lines) | `update.test.js` (and release/install scripts tests) | Direct tests exist; keep fail-closed on shape/hash (see changelog hardening). |
| `sidecar/src/downloads.js` | Download path/URL handling | `sidecar/src/downloads.js` | `downloads.test.js`, `install_release_url.test.js` | Direct tests exist. |
| `sidecar/src/mcp/client.js` | MCP client / tool-result boundary | `sidecar/src/mcp/client.js` | `mcp.test.js`, `mcp_server.test.js`, `injection_mcp_error.test.js`, `connectors_http.test.js` | Direct tests exist; injection/error-path covered. |
| `sidecar/src/record.js` | AI record (never-content promise) / retention / redaction | `sidecar/src/record.js` (715 lines) | `record.test.js`, `turndump_sanitize.test.js` | Direct tests exist (content-leak regression). |
| `sidecar/src/attachments.js` | Attachment ingest / path handling | `sidecar/src/attachments.js:1-118` | `attach.test.js`, `documents.test.js`, `redaction.test.js` | Moderate; attachment read path covered indirectly. |
| `sidecar/src/folder.js` | Folder pick / containment | `sidecar/src/folder.js` | `folder.test.js`, `tui_foldercheck.test.js` | Direct tests exist. |
| `sidecar/src/workflows.js` | Workflow/plan file resolution (strict mode) | `sidecar/src/workflows.js` | `workflows_docs.test.js`, `file_resolution_hardening.test.js` | Direct tests exist; strict resolveDoc pinned. |

## Desktop (electron)

| Module | Security role | Key anchors (file:line) | Direct tests | Gap / note |
|---|---|---|---|---|
| `desktop/electron/main/security.js` | Trusted-sender IPC guard; safe external URL; session hardening | `isTrustedSender` @ `desktop/electron/main/security.js:54`; `guardIpc` wraps `ipcMain.handle` @ `:63-75`; `install`/permissions @ `:117` | `desktop/electron/test/security.test.js`, `ipc-boundary.test.js`, `web_guard.test.js` | Direct tests exist. |
| `desktop/electron/main/preload.js` | contextBridge allowlist (renderer surface) | `contextBridge.exposeInMainWorld('lexvault',...)` @ `desktop/electron/main/preload.js:14-50` | `ipc-boundary.test.js` (boundary), `security.test.js` | Direct boundary test exists; preload allowlist is small/explicit. |
| `desktop/electron/main/main.js` | IPC handler registration / privileged actions | `ipcMain.handle(...)` registrations @ `desktop/electron/main/main.js:370,382,392,462,469,473,...` | `ipc-boundary.test.js`, `security.test.js`, `local_api_boundary.test.js` | Handlers go through guardIpc; per-handler authz/arg validation relies on handler code — review on change. |
| `desktop/electron/main/updater*.js` | Update verification/apply | updater modules under `desktop/electron/main/` | `updater_hash_gate.test.js`, `updater_install_pending.test.js` | Direct tests exist. |

## Add-in (Office taskpane)

| Module | Security role | Key anchors (file:line) | Direct tests | Gap / note |
|---|---|---|---|---|
| `add-in/manifest.xml` | Word add-in origin/surface declaration | `AppDomain` + `SourceLocation` localhost https @ `add-in/manifest.xml:19-29,98-106` | **`sidecar/test/addin_origin_contract.test.js` (this PR)** | Gap before this change: no test pinned manifest origin allowlist. |
| `add-in/outlook-manifest.xml` | Outlook add-in origin/surface declaration | localhost https only @ `add-in/outlook-manifest.xml:17-23,38,93` | **`sidecar/test/addin_origin_contract.test.js` (this PR)** | Same gap, now pinned. |
| `add-in/taskpane.html` | Taskpane CSP + script origins | CSP + Office CDN script @ `add-in/taskpane.html:7-10`; local scripts only @ `:365-377` | **`sidecar/test/addin_origin_contract.test.js` (this PR)** | Gap before this change: no test pinned script/CSP contract. |
| `add-in/outlook.html` | Outlook pane CSP + script origins | CSP + Office CDN script @ `add-in/outlook.html:7-10` | **`sidecar/test/addin_origin_contract.test.js` (this PR)** | Same gap, now pinned. |
| `add-in/taskpane.js` | Pane runtime (talks to local engine) | `add-in/taskpane.js` | `addin_pane.test.js` (UI/wording contract) | UI contract exists; no runtime origin-negotiation test (limited by Office host). |

## Top gaps (ranked, post this PR)

1. **Server route authz drift (P0, ongoing).** `server.js` still carries the largest unaudited surface by line count; per-route authz pins exist for recent sensitive routes but not a generated/complete matrix. Next defensible step: enumerate every `POST /api/` handler and assert hub-token requirement by default (allowlist exceptions: pane-static, health). 
2. **Desktop per-handler argument validation (P1).** `guardIpc` pins sender trust; individual `ipcMain.handle` handlers should each validate untrusted args (URLs/paths/ids). Next: add a table-driven test over handlers that accept paths/URLs.
3. **Add-in runtime message/origin behaviour (P1).** Static manifest/CSP now pinned; runtime postMessage/origin handling is constrained by Office but not fuzzed. Next: small browser-context test harness or documented manual probe (blocked on Office host runtime in CI).
4. **MCP result-to-model boundary (P1).** Injection fixtures exist (`injection_mcp_error.test.js`), but no contract test pins that MCP tool result fields are treated as untrusted data in all model-facing render paths. Next: extend injection fixtures to cover each MCP result field rendered into prompts.

## Evidence (this change)

- Added `sidecar/test/addin_origin_contract.test.js` (4 tests).
- Fail-before (mutation): replacing `https://localhost:18001/taskpane.html` with `https://evil.example/taskpane.html` in the Word manifest triggers `unexpected origin https://evil.example/taskpane.html` (red). Reverting passes.
- Pass-after: `node --test test/addin_origin_contract.test.js` → 4/4 pass; sidecar suite and desktop suite green (see PR/RESULT).
