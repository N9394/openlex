# Testing

The engine tests live in `sidecar/test` and run on Node 22 (`/opt/node22/bin` on the pod).
Tests are offline: no paid model calls, no real client data, no network beyond loopback stubs.

## Baseline

Measured 2026-12-18 on Linux x86_64, Node 22, worktree at `a978649` plus the branch that
pinned these numbers. Update the table in the same PR whenever a test is added or removed.

| command | tests | pass | skip | fail |
|---|---|---|---|---|
| `cd sidecar && node --test test/*.test.js` | 1267 | 1233 | 34 | 0 |
| `cd sidecar && node --test` (default discovery) | 1270 | 1236 | 34 | 0 |
| `node --test desktop/electron/test/*.test.js` | 184 | 182 | 2 | 0 |

`node --test` with no path also walks `test/fixtures`; fixture helper drivers therefore live
in `sidecar/test-support/`, not under `test/`, so the runner does not execute them as tests.

## Skips are explicit

A test that needs something the host may not have is skipped with a reason, never failed:

- `better-sqlite3` is an optional native dep; without it the sqlite arms of
  `file_modes.test.js` (and `citation.test.js`) skip with `better-sqlite3 not installed`.
- POSIX file-mode tests skip on Windows (ACL-based modes).

Manual end-to-end scripts that need a live model or engine are named so the runner cannot
pick them up (for example `sidecar/preread-e2e.js`, which needs
`LEXVAULT_LLM_URL=http://127.0.0.1:11439`).

A red baseline means a regression: fix it or record the failure with its exact command and
environment before changing the table.
