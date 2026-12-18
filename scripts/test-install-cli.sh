#!/usr/bin/env bash
# Tests `install.sh` (CLI + engine) against a fake release served from this
# computer (no network, no real release needed). Used by CI on Linux/macOS.
#
#   bash scripts/test-install-cli.sh
#
# Checks: the CLI is installed from a release whose checksum matches (with
# OPENLEX_ALLOW_UNVERIFIED=1, since the fake release carries no signature);
# the SHA256SUMS fallback works; a checksum mismatch stops the install and
# leaves nothing behind; a release with no checksum is refused; an install
# without ALLOW_UNVERIFIED is refused for origin (no signature bundle).
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
V=9.9.9
WORK=$(mktemp -d)
PORT=${PORT:-8791}
SERVER=""
cleanup() { [ -n "$SERVER" ] && kill "$SERVER" 2>/dev/null || true; rm -rf "$WORK"; }
trap cleanup EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
if command -v sha256sum >/dev/null; then SHA="sha256sum"; else SHA="shasum -a 256"; fi

HOME_FAKE="$WORK/home"
PREFIX="$WORK/prefix"
BIN_DIR="$WORK/bin"
mkdir -p "$HOME_FAKE" "$WORK/good" "$WORK/sums" "$WORK/bad" "$WORK/none" "$PREFIX" "$BIN_DIR"

mkdir -p "$WORK/src/openlex-$V"
printf '#!/bin/sh\necho fake OpenLex %s\n' "$V" > "$WORK/src/openlex-$V/openlex"
chmod +x "$WORK/src/openlex-$V/openlex"
printf '{"name":"openlex","version":"%s"}\n' "$V" > "$WORK/src/openlex-$V/package.json"
(cd "$WORK/src" && tar -czf "$WORK/good/openlex-$V.tar.gz" "openlex-$V")
F="openlex-$V.tar.gz"

(cd "$WORK/good" && $SHA "$F" > "$F.sha256")

cp "$WORK/good/$F" "$WORK/sums/$F"
(cd "$WORK/sums" && $SHA "$F" >> SHA256SUMS)

cp "$WORK/good/$F" "$WORK/bad/$F"
printf 'tampered' >> "$WORK/bad/$F"
cp "$WORK/good/$F.sha256" "$WORK/bad/$F.sha256"

cp "$WORK/good/$F" "$WORK/none/$F"

(cd "$WORK" && exec python3 -m http.server "$PORT" --bind 127.0.0.1 >"$WORK/http.log" 2>&1) &
SERVER=$!
for _ in $(seq 1 50); do curl -fsS "http://127.0.0.1:$PORT/" >/dev/null 2>&1 && break; sleep 0.2; done

# run DIR [ALLOW]: install.sh against the fake release in DIR.
run() {
  local dir="$1" allow="${2:-0}"
  OPENLEX_VERSION=$V OPENLEX_RELEASE_URL="http://127.0.0.1:$PORT/$dir" \
    HOME="$HOME_FAKE" OPENLEX_ALLOW_UNVERIFIED="$allow" \
    bash "$HERE/install.sh" --prefix "$PREFIX" --bin-dir "$BIN_DIR" >"$WORK/$dir.log" 2>&1
  return $?
}

# Good case (ALLOW_UNVERIFIED=1): exit 0, binary installed and runnable, warning printed.
if run good 1; then
  [ -x "$PREFIX/current/openlex" ] || fail "good: openlex not installed"
  "$PREFIX/current/openlex" >/dev/null 2>&1 || fail "good: installed openlex not runnable"
  grep -q "WITHOUT origin verification" "$WORK/good.log" || fail "good: expected unverified warning"
  echo "PASS: good install (ALLOW_UNVERIFIED=1, exit 0, warning printed)"
else
  fail "good: install exited non-zero"; cat "$WORK/good.log"
fi

rm -rf "$PREFIX/versions" "$PREFIX/current" "$BIN_DIR/openlex"

# SHA256SUMS fallback (ALLOW_UNVERIFIED=1): exit 0.
if run sums 1; then
  [ -x "$PREFIX/current/openlex" ] || fail "sums: openlex not installed"
  echo "PASS: SHA256SUMS fallback (exit 0)"
else
  fail "sums: install exited non-zero"; cat "$WORK/sums.log"
fi

rm -rf "$PREFIX/versions" "$PREFIX/current" "$BIN_DIR/openlex"

# Tampered case: exit 1, checksum mismatch, nothing installed.
if run bad 1; then
  fail "bad: tampered install unexpectedly succeeded"
else
  grep -q "checksum mismatch" "$WORK/bad.log" || fail "bad: expected checksum mismatch message"
fi
if [ -e "$PREFIX/current" ] || [ -e "$BIN_DIR/openlex" ]; then fail "bad: install left files behind"; fi
echo "PASS: tampered install refused (exit non-zero, nothing left behind)"

# Missing checksum case: exit 1.
if run none 1; then
  fail "none: install without checksum unexpectedly succeeded"
else
  grep -q "no checksum\|checksum download failed\|has no checksum" "$WORK/none.log" || fail "none: expected missing-checksum message"
fi
if [ -e "$PREFIX/current" ] || [ -e "$BIN_DIR/openlex" ]; then fail "none: install left files behind"; fi
echo "PASS: missing-checksum install refused (exit non-zero)"

# Origin-blocked case: no ALLOW_UNVERIFIED, no bundle -> exit 1.
if run good 0; then
  fail "origin: install without ALLOW_UNVERIFIED unexpectedly succeeded"
else
  grep -q "no signature bundle\|could not be verified" "$WORK/good.log" || fail "origin: expected origin-blocked message"
fi
if [ -e "$PREFIX/current" ] || [ -e "$BIN_DIR/openlex" ]; then fail "origin: install left files behind"; fi
echo "PASS: origin-blocked install refused (exit non-zero)"

echo "ALL PASS: test-install-cli.sh"
