#!/usr/bin/env bash
# Tests `install.sh --app` against a fake release served from this computer
# (no network, no real release needed). Used by CI on macOS and Linux.
#
#   bash scripts/test-install-app.sh
#
# Checks (fail-closed arm table, task 503518d85529 / f74 F5/F9/F10):
#   good (per-file sha256, cosign stub ok) ...... installs, signature message
#   sums (SHA256SUMS only, cosign stub ok) ...... installs, signature message
#   bad (tampered bytes, sha256 of good) ........ stops, nothing installed, 0 tool calls
#   nobundle (no .bundle) ....................... stops, 0 tool calls
#   nobundle + OPENLEX_ALLOW_UNVERIFIED=1 ....... installs with a loud warning
#   badbundle (bundle the stub cosign rejects) .. stops
#   good with no cosign/gh on PATH .............. stops (origin unverifiable)
#   ghgood (GH stub ok) ......................... installs; args carry --signer-workflow pin
#   otherwf (attestation from another workflow) . stops under the gh stub: without the
#                                                 --signer-workflow pin gh would accept it
#   userinfo URL (http://127.0.0.1:PORT@host/) .. stops before any download (0 requests)
#   plain http non-loopback URL ................. stops before any download (0 requests)
# macOS: a tiny dmg made with hdiutil, the app has no quarantine flag. Linux:
# the AppImage is executable and has a menu entry.
# OPENLEX_APP_DIR (optional): where the app goes (default: the installer's
# default, /Applications on macOS, ~/Applications on Linux).
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
BASH_BIN=$(command -v bash)
V=9.9.9
WORK=$(mktemp -d)
export HOME="$WORK/home"   # the installer runs with this HOME; keep the checks in step
unset XDG_DATA_HOME        # ditto: the installer runs without it (env -i below)
PORT=${PORT:-8765}
SERVER=""
cleanup() { [ -n "$SERVER" ] && kill "$SERVER" 2>/dev/null; rm -rf "$WORK"; }
trap cleanup EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
if command -v sha256sum >/dev/null; then SHA="sha256sum"; else SHA="shasum -a 256"; fi

mkdir -p "$WORK/good" "$WORK/sums" "$WORK/bad" "$WORK/nobundle" "$WORK/badbundle" "$WORK/otherwf" "$WORK/home"
case "$(uname -s)" in
  Darwin)
    app="$WORK/src/OpenLex.app"
    mkdir -p "$app/Contents/MacOS"
    printf '#!/bin/sh\necho fake OpenLex\n' > "$app/Contents/MacOS/OpenLex"
    chmod +x "$app/Contents/MacOS/OpenLex"
    cat > "$app/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>OpenLex</string>
<key>CFBundleIdentifier</key><string>com.lexvault.app.test</string>
<key>CFBundleName</key><string>OpenLex</string>
<key>CFBundleShortVersionString</key><string>$V</string>
</dict></plist>
EOF
    ln -s /Applications "$WORK/src/Applications"
    hdiutil create -quiet -volname "OpenLex $V" -srcfolder "$WORK/src" -format UDZO -ov "$WORK/fake.dmg"
    FILES=("OpenLex-$V-mac-arm64.dmg" "OpenLex-$V-mac-x64.dmg")
    for f in "${FILES[@]}"; do cp "$WORK/fake.dmg" "$WORK/good/$f"; done
    ;;
  Linux)
    FILES=("OpenLex-$V-linux-x64.AppImage")
    printf '#!/bin/sh\necho fake OpenLex\n' > "$WORK/good/${FILES[0]}"
    ;;
  *) fail "macOS or Linux only" ;;
esac

# The bundle is only a marker for the stubs below: GOOD verifies, BAD is
# rejected by the cosign stub, OTHER stands for an attestation made by a
# different workflow (accepted by gh only when no --signer-workflow pin is
# passed — that acceptance is the F9 bypass).
for f in "${FILES[@]}"; do
  (cd "$WORK/good" && $SHA "$f" > "$f.sha256")
  printf 'GOOD bundle for %s\n' "$f" > "$WORK/good/$f.bundle"
  cp "$WORK/good/$f" "$WORK/sums/$f"; cp "$WORK/good/$f.bundle" "$WORK/sums/$f.bundle"
  (cd "$WORK/sums" && $SHA "$f" >> SHA256SUMS)
  cp "$WORK/good/$f" "$WORK/bad/$f"; printf 'tampered' >> "$WORK/bad/$f"
  cp "$WORK/good/$f.sha256" "$WORK/bad/$f.sha256"; cp "$WORK/good/$f.bundle" "$WORK/bad/$f.bundle"
  cp "$WORK/good/$f" "$WORK/nobundle/$f"; cp "$WORK/good/$f.sha256" "$WORK/nobundle/$f.sha256"
  cp "$WORK/good/$f" "$WORK/badbundle/$f"; cp "$WORK/good/$f.sha256" "$WORK/badbundle/$f.sha256"
  printf 'BAD bundle for %s\n' "$f" > "$WORK/badbundle/$f.bundle"
  cp "$WORK/good/$f" "$WORK/otherwf/$f"; cp "$WORK/good/$f.sha256" "$WORK/otherwf/$f.sha256"
  printf 'OTHER-WORKFLOW attestation for %s\n' "$f" > "$WORK/otherwf/$f.bundle"
done

# Hermetic tool PATH for the installer: a farm of the system tools it needs
# (never a real cosign/gh), plus the per-mode stubs. The installer then sees
# exactly the tools each arm intends.
mkdir -p "$WORK/sysbin"
for t in bash sh env uname curl tar sed awk cut head mktemp rm mkdir cp mv chmod cat dirname basename sleep seq grep ln ls date sysctl hdiutil ditto pgrep tr sha256sum shasum; do
  p=$(command -v "$t" 2>/dev/null) && ln -sf "$p" "$WORK/sysbin/$t"
done

make_stubs() {  # $1: cosign | gh | none
  rm -rf "$WORK/stubbin"; mkdir -p "$WORK/stubbin"
  case "$1" in
    cosign)
      cat > "$WORK/stubbin/cosign" <<'EOF'
#!/bin/sh
echo "cosign $*" >> "$FAKE_TOOL_LOG"
bundle=""; prev=""
for a in "$@"; do [ "$prev" = "--bundle" ] && bundle="$a"; prev="$a"; done
if [ -n "$bundle" ] && grep -q BAD "$bundle" 2>/dev/null; then exit 1; fi
exit 0
EOF
      cat > "$WORK/stubbin/gh" <<'EOF'
#!/bin/sh
echo "gh $*" >> "$FAKE_TOOL_LOG"
exit 1
EOF
      ;;
    gh)
      cat > "$WORK/stubbin/gh" <<'EOF'
#!/bin/sh
echo "gh $*" >> "$FAKE_TOOL_LOG"
case "${1:-}" in
  auth) exit 0 ;;
  attestation)
    pin=""; prev=""
    for a in "$@"; do [ "$prev" = "--signer-workflow" ] && pin="$a"; prev="$a"; done
    shift 2
    file="${1:-}"
    if [ -n "$file" ] && grep -q OTHER "$file.bundle" 2>/dev/null; then
      [ -z "$pin" ] && exit 0 || exit 1
    fi
    exit 0 ;;
esac
exit 0
EOF
      ;;
    none) ;;
    *) fail "unknown stub mode $1" ;;
  esac
  chmod +x "$WORK/stubbin/"* 2>/dev/null || true
}

(cd "$WORK" && exec python3 -m http.server "$PORT" --bind 127.0.0.1 >"$WORK/http.log" 2>&1) &
SERVER=$!
for _ in $(seq 1 50); do curl -fsS "http://127.0.0.1:$PORT/" >/dev/null 2>&1 && break; sleep 0.2; done

run() {  # run DIR [cosign|gh|none] [URL] [allow]
  local dir="$1" mode="${2:-cosign}" url="${3:-}" allow="${4:-}"
  make_stubs "$mode"
  : > "$WORK/tool.log"
  local allow_env=""
  [ "$allow" = allow ] && allow_env="OPENLEX_ALLOW_UNVERIFIED=1"
  env -i PATH="$WORK/stubbin:$WORK/sysbin" HOME="$WORK/home" FAKE_TOOL_LOG="$WORK/tool.log" \
    OPENLEX_VERSION="$V" OPENLEX_APP_DIR="${OPENLEX_APP_DIR:-}" $allow_env \
    OPENLEX_RELEASE_URL="${url:-http://127.0.0.1:$PORT/$dir}" \
    "$BASH_BIN" "$HERE/install.sh" --app 2>&1 | tee "$WORK/$dir-$mode${allow:+-allow}.log"
  return "${PIPESTATUS[0]}"
}

check_installed() {
  case "$(uname -s)" in
    Darwin)
      dest="${OPENLEX_APP_DIR:-/Applications}"
      [ -x "$dest/OpenLex.app/Contents/MacOS/OpenLex" ] || fail "OpenLex.app not installed in $dest"
      [ ! -e "$dest/.OpenLex.app.new" ] || fail "staging copy left behind"
      if xattr -p com.apple.quarantine "$dest/OpenLex.app" >/dev/null 2>&1; then fail "the app has a quarantine flag"; fi
      if hdiutil info | grep -q "OpenLex-$V-mac"; then fail "the dmg is still mounted"; fi
      ;;
    Linux)
      dest="${OPENLEX_APP_DIR:-$HOME/Applications}"
      [ -x "$dest/OpenLex.AppImage" ] || fail "AppImage not installed or not executable"
      [ "$("$dest/OpenLex.AppImage")" = "fake OpenLex" ] || fail "AppImage does not run"
      grep -q "^Exec=\"$dest/OpenLex.AppImage\"" "${XDG_DATA_HOME:-$HOME/.local/share}/applications/openlex.desktop" || fail "no menu entry"
      ;;
  esac
}

marker() {
  case "$(uname -s)" in
    Darwin) echo "${OPENLEX_APP_DIR:-/Applications}/OpenLex.app/Contents/MacOS/OpenLex" ;;
    Linux) echo "${OPENLEX_APP_DIR:-$HOME/Applications}/OpenLex.AppImage" ;;
  esac
}
marker_hash() { $SHA "$(marker)" | cut -d' ' -f1; }
unchanged() { [ "$(marker_hash)" = "$1" ] || fail "the installed app was changed by a failed install"; }
# Every arm installs identical fake bytes, so a plain hash cannot tell a
# wrongly-proceeding install from an abort. Tamper the marker first: only
# an install that actually ran would overwrite it back to the fake bytes.
tamper_marker() { printf 'arm-marker' >> "$(marker)"; }
requests() { grep -c '"GET ' "$WORK/http.log" || true; }

echo "== install from a release with per-file checksums (cosign stub verifies)"
run good cosign || fail "install failed"
grep -q "sha256 matches" "$WORK/good-cosign.log" || fail "no checksum message"
grep -q "signature (cosign)" "$WORK/good-cosign.log" || fail "no cosign signature message"
grep -q "verify-blob" "$WORK/tool.log" || fail "cosign stub was not called"
check_installed

echo "== install from a release with only SHA256SUMS"
run sums cosign || fail "install (SHA256SUMS) failed"
grep -q "sha256 matches" "$WORK/sums-cosign.log" || fail "no checksum message (SHA256SUMS)"
grep -q "signature (cosign)" "$WORK/sums-cosign.log" || fail "no cosign signature message (SHA256SUMS)"
check_installed

echo "== checksum mismatch must stop the install before any origin tool runs"
tamper_marker; before=$(marker_hash)
if run bad cosign; then fail "install went ahead despite a checksum mismatch"; fi
grep -q "checksum mismatch" "$WORK/bad-cosign.log" || fail "no mismatch message"
[ ! -s "$WORK/tool.log" ] || fail "an origin tool ran despite the checksum mismatch"
unchanged "$before"

echo "== missing .bundle must stop (no same-origin-checksum-only fallback)"
if run nobundle cosign; then fail "install went ahead without a signature bundle"; fi
grep -q "no signature bundle" "$WORK/nobundle-cosign.log" || fail "no missing-bundle message"
[ ! -s "$WORK/tool.log" ] || fail "an origin tool ran without a bundle"
unchanged "$before"

echo "== missing .bundle with the explicit opt-in installs loudly"
run nobundle cosign "" allow || fail "opt-in install failed"
grep -q "WITHOUT origin verification" "$WORK/nobundle-cosign-allow.log" || fail "no loud unverified warning"
check_installed
tamper_marker; before=$(marker_hash)

echo "== a bundle the signature check rejects must stop the install"
if run badbundle cosign; then fail "install went ahead despite a bad signature"; fi
grep -q "signature does not match" "$WORK/badbundle-cosign.log" || fail "no signature-mismatch message"
unchanged "$before"

echo "== bundle present but no cosign/gh available must stop"
if run good none; then fail "install went ahead with origin unverifiable (no tools)"; fi
grep -q "could not be verified" "$WORK/good-none.log" || fail "no unverifiable-origin message"
unchanged "$before"

echo "== gh attestation path installs and pins the signer workflow"
run good gh || fail "gh install failed"
grep -q "attestation (gh)" "$WORK/good-gh.log" || fail "no gh attestation message"
grep -q -- "--signer-workflow N9394/openlex/.github/workflows/release.yml" "$WORK/tool.log" || fail "gh was not pinned to the release workflow"
check_installed
tamper_marker; before=$(marker_hash)

echo "== an attestation from another workflow must stop the install"
if run otherwf gh; then fail "install went ahead on another workflow's attestation"; fi
grep -q "attestation does not match" "$WORK/otherwf-gh.log" || fail "no attestation-mismatch message"
unchanged "$before"

echo "== userinfo-form loopback URL must stop before any download"
n0=$(requests)
if run good cosign "http://127.0.0.1:$PORT@127.0.0.1:$PORT/good"; then fail "install went ahead from a userinfo-form URL"; fi
grep -q "must not contain credentials" "$WORK/good-cosign.log" || fail "no userinfo message"
[ "$(requests)" = "$n0" ] || fail "a download happened despite the userinfo URL"
unchanged "$before"

echo "== plain http to a non-loopback host must stop before any download"
n0=$(requests)
if run good cosign "http://mirror.example.invalid/release"; then fail "install went ahead over plain http"; fi
grep -q "must use https" "$WORK/good-cosign.log" || fail "no https-required message"
[ "$(requests)" = "$n0" ] || fail "a download happened despite the plain-http URL"
unchanged "$before"

echo "OK: install.sh --app"
