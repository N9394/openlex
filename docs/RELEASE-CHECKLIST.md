# Release checklist: what CI proves, what a person still checks

Every pull request runs the packaging jobs below on GitHub's runners, so a
green PR means the installers build from that commit (macOS Apple Silicon
in PR CI; Intel mac-x64 builds on release tags only). A release adds signing,
attestations and full installer builds on tags (`.github/workflows/release.yml`).
What no runner can prove is listed here, with the manual step that covers it.
Nothing on this page is silently assumed: if a step cannot be done, the
release notes say so.

## Proven by CI on every pull request

| Platform | CLI tarball | Desktop installer (unsigned) |
|---|---|---|
| Linux | built, checked, and rebuilt byte-for-byte (`package`) | AppImage built; packaged app launched under Xvfb, engine + Qdrant answer (`desktop`) |
| macOS (Apple Silicon) | built and checked: unpacks with no symlinks, `./openlex help` runs (`package-xplat`) | dmg + zip built; packaged files, bundled Qdrant `--version`, engine `/health` under the packaged Electron, and the ONNX self-test pass (`desktop-xplat`) |
| Windows | built and checked under Git Bash (`package-xplat`) | NSIS setup built; same packaged-app smoke as macOS (`desktop-xplat`) |

The engine test suite and the install scripts additionally run on all three
operating systems (the `test` and `installers` jobs in `ci.yml`).

## Proven only by a tagged release build

- macOS Intel (`mac-x64`) installers: built on an Apple Silicon runner and
  checked as files only; the app itself is not started there.
- The macOS update zip's bundle id, version and framework symlinks, and the
  `latest*.yml` update metadata with SHA-512s matching the built files.
- Checksums, Sigstore bundles and GitHub attestations for every file, all
  verified in the release workflow before the draft release is created.

## Manual steps before publishing a release (a person, on a real machine)

CI cannot cover these; do them once per release and tick them off here (or in
the draft release notes) before pressing "Publish release":

1. **GUI launch, macOS and Windows.** Install the built app from the draft
   release on a real Mac and a real Windows PC, start it, and open one matter
   end to end. The CI smoke starts the engine and Qdrant from the packaged
   files but never opens the window on macOS/Windows; only the Linux job
   launches the whole app (under Xvfb).
2. **First open of an unsigned build.** On macOS, right-click → Open past
   Gatekeeper; on Windows, SmartScreen → More info → Run anyway (see
   [desktop app guide](guides/desktop-app.md)). If the release is signed,
   confirm instead that both prompts are gone and, on macOS, that
   `codesign --verify` and `spctl --assess` pass (the release workflow checks
   this when the signing secrets are configured).
3. **Signing secrets.** Until the `APPLE_*` / `AZURE_*` repository secrets
   exist, installers are unsigned (ad hoc on macOS) and the release
   workflow's `installer-gate` job reports signing as not configured. If a
   release is published in that state, the notes must say the builds are
   unsigned and point at the first-open steps above.
4. **Real user profiles.** Secret storage round-trips on a real profile
   (macOS Keychain prompt, Windows Credential Manager/DPAPI), and
   `install.ps1` on a fresh Windows PowerShell 5.1 and PowerShell 7 profile,
   `install.sh --app` on a fresh Mac. CI runs the install scripts on its
   runner profiles, but a runner profile is not a user's profile; and for
   secret storage CI tests use a fake in-memory store, so the real
   Keychain/DPAPI round-trip is manual-only.
5. **Intel Mac.** If an Intel Mac is available, launch the `mac-x64` build
   once (step 1); otherwise say in the release notes that it is built and
   smoke-checked as files only.

## Local equivalents

The CI packaging steps are the commands in `ci.yml`; locally, on the target
machine:

```bash
bash scripts/package-cli.sh && bash scripts/check-cli-tarball.sh   # CLI tarball, any OS (Git Bash on Windows)
cd desktop/electron
node scripts/prepare-resources.js --mac --arm64   # or --win --x64, --linux --x64
npx electron-builder --mac --arm64 --publish never # or --win / --linux
node scripts/smoke-packaged.js --arch=arm64        # add --launch for a GUI start
```
