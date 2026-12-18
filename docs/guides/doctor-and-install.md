# Install, doctor, and diagnostics

## One-line install (still works)

macOS / Linux (CLI + engine):

```sh
curl -fsSL https://openlex.pinemarshlands.com/install | bash
```

Windows (PowerShell):

```powershell
irm https://openlex.pinemarshlands.com/install.ps1 | iex
```

The installer is per-user by default, idempotent, and fail-closed: every file is
verified against its published SHA-256 before it is used. If cosign or `gh` is
installed, the Sigstore signature / GitHub attestation is also verified.
A missing or mismatched checksum stops the install.

## Install flags

### install.sh (macOS/Linux)

| Flag | Purpose |
|---|---|
| `--version X.Y.Z` | Install a specific version. |
| `--dir DIR` / `--prefix DIR` | Custom install directory (default `~/.openlex`). Per-user. |
| `--bin-dir DIR` | Where the `openlex` launcher is linked (default `~/.local/bin`). |
| `--app` / `--all` | Install desktop app only / CLI+app. |
| `--silent` | Less output (for scripts). |
| `--no-modify-path` | Do not print PATH modification instructions. |
| `--proxy URL` | HTTP(S) proxy for downloads (also respects `HTTPS_PROXY`). |
| `--offline DIR --version X.Y.Z` | Install from a local directory containing release files + `.sha256`/`SHA256SUMS` (no download). Checksums are still verified (fail-closed). |

Examples:

```sh
# custom per-user dir
curl -fsSL https://openlex.pinemarshlands.com/install | bash -s -- --dir ~/.local/openlex --bin-dir ~/.local/bin

# corporate proxy
curl -fsSL https://openlex.pinemarshlands.com/install | bash -s -- --proxy http://proxy.corp:3128

# offline/air-gapped (files pre-downloaded, checksum verified)
bash install.sh --offline /media/usb/openlex --version 0.3.4 --dir ~/.openlex
```

### install.ps1 (Windows)

Parameters / env vars: `-App`, `-All`, `-Silent`, `-NoPath`, `-Proxy`, `-FromDir`,
`-Version`, `-Dir`, `-BinDir` (also `OPENLEX_*` env vars). Same fail-closed
checksum behavior; offline installs verify local checksums.

## `openlex doctor`

Checks the install and reports the top failure modes with fixes. Runs locally even
when the engine is not running.

```sh
openlex doctor            # human-readable report
openlex doctor --json     # machine-readable
openlex doctor --bundle diagnostics.json   # redacted support bundle
openlex doctor --open     # open the local doctor UI (engine /doctor page)
```

The report includes: OS/arch, Node version, RAM, disk space, data folder
writability, port 18001 conflict, local HTTPS cert, proxy/TLS env (redacted),
Word/Office detection, engine health, provider/model config (no secrets),
local model file, logs location, and a support code.

Top failure modes it catches:

1. Node.js missing or too old (needs >= 20).
2. Engine not running / not reachable.
3. Port conflict (18001 in use by something else).
4. Disk space too low.
5. No model/provider configured or API key missing.
6. TLS/certificate/proxy problem (local cert missing, localhost not excluded from proxy, corporate CA).

No API keys, tokens, document content, or matter names are included in the report
or the diagnostics bundle.

When the engine is running, the doctor UI is also available at
`http://127.0.0.1:18001/doctor` (or the engine's configured port).

## First-run demo

On a fresh install with no matters, OpenLex seeds a clearly labelled
**"Sample matter (demo)"** (Acme Ltd sample, no real client data). It works
without a model or key so the install feels alive; delete it when you create a
real matter.

## Code signing / notarization (not implemented — requirements & test plan)

Owner certificates are required; this repo does not hold them. Do not disable
signature verification.

### macOS (Apple Developer Program + notarization)

Requirements:
- Apple Developer Program team, Developer ID Application certificate.
- Xcode/notarytool credentials (App Store Connect API key or Apple ID app password) stored as CI secrets.
- Hardened runtime, entitlements, `codesign --timestamp --options runtime`.
- Notarize the dmg/zip with `xcrun notarytool submit --wait`, staple with `xcrun stapler staple`.
- Verify: `spctl --assess -vv` and Gatekeeper opens without warning.

Test plan:
- Build signed artifact in CI on a tagged release with secrets present.
- On a clean macOS VM (no prior trust): download dmg, open without right-click override; confirm no Gatekeeper/SmartScreen-style warning.
- Verify signature: `codesign --verify --deep --strict` and `spctl -a -t open`.
- Confirm auto-update accepts only signed builds.

### Windows (Authenticode / Azure Trusted Signing)

Requirements:
- Azure Trusted Signing (or EV code signing cert) account; CI secrets for tenant/client/cert profile.
- Sign the NSIS installer and binaries with `signtool` / Azure Trusted Signing action, timestamped.
- Verify: `signtool verify /pa`.

Test plan:
- Build signed installer in CI on a tagged release.
- On a clean Windows VM: run installer; confirm SmartScreen does not block (reputation may still require time for new certs).
- Verify signature in file properties and with `signtool verify /pa`.
- Confirm uninstall/upgrade keeps user data.

### Linux

- AppImage is not code-signed by default; keep sha256 + Sigstore/attestation (already in release workflow).
- For enterprise repos: provide signed deb/rpm in a later packaging task (out of scope).

## Recovery / diagnostics bundle

`openlex doctor --bundle diagnostics.json` writes a redacted JSON bundle (support
code, OS/version, checks, no secrets/content). Attach it to a support request.

Logs: `~/.lexvault/logs/` (or `$OPENLEX_DATA_DIR/logs/`).
