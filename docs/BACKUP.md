# Backup and restore

OpenLex keeps its data in **two roots**, not one. A backup that copies only the
data dir restores matters and conversations but loses the documents.

| what | where (default) | override |
| --- | --- | --- |
| data dir: matters, sessions, analyses, batches, spend, settings, activity/audit logs | `~/.lexvault` | `LEXVAULT_DATA_DIR` |
| workspace: matter folders, documents, exports, file history | `~/LexVault` | `OPENLEX_WORKSPACE` (or Settings) |
| API keys | the OS credential store | `OPENLEX_KEY_<PROVIDER>` env override |

The keys themselves are not in either root. On Windows a DPAPI blob sits in
`<data dir>/secrets`, but it is only decryptable by the same Windows user, so a
restore to another machine needs the keys re-entered. On macOS and Linux the keys
live in the login Keychain / libsecret and must be re-entered after a restore too.

## Backing up

1. Quit OpenLex (the engine and the desktop app) so no file is being written.
2. Copy **both** roots, keeping their contents:
   - the data dir (`~/.lexvault` by default),
   - the workspace (`~/LexVault` by default).
3. Keep the copy encrypted (it holds client documents and matter text).

Documents referenced from outside the workspace (for example a contract opened
from `~/Downloads` and analysed in place) are stored with their absolute path and
are **not** part of either root. Copy them separately if they matter.

## Restoring

1. Put both roots back (any location works; the paths are configurable).
2. Before opening the app, check the restored pair:

   ```
   node scripts/restore-drill.js --data <data dir> --workspace <workspace> --json
   ```

   It reports the missing roots and every stored path that does not resolve. A
   data-dir-only restore prints `missing: ["workspace"]` and exits 1.
3. Start OpenLex with `LEXVAULT_DATA_DIR` / `OPENLEX_WORKSPACE` (or the Settings)
   pointing at the restored roots, and re-enter the API keys.

Batch and analysis records store document and export paths relative to these
roots (`ws:<path>` inside the workspace, `data:<path>` inside the data dir), so a
restored pair resolves even when the absolute location changed. Records written
by older versions keep absolute paths; the drill lists them as dead when the old
root is gone, and re-adding the document is the honest fix.

## What the drill checks

- both roots exist (and names the missing one),
- every batch file path resolves and exists,
- every analysis document and export path resolves and exists,
- matters and conversations are readable,
- a child process reads the restored copy exactly like a freshly started app
  (the test also re-exports one analysis and compares the bytes).
