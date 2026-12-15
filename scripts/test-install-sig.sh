#!/usr/bin/env bash
# Origin-check (signature/attestation) regression tests for the `fetch` path
# in scripts/install.sh (item 335: installer tests covered checksums only).
#
#   bash scripts/test-install-sig.sh
#
# Drives the REAL install.sh fetch() logic with stubbed curl/cosign/gh on PATH
# (args-only, no network, no real release). Asserts fail-closed (die) on:
# bad cosign bundle, bad gh attestation, tampered file vs checksum; and
# documents that a missing verifier is WARN-only (checksum-only) while a
# matching signature passes.
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
pass() { echo "ok: $*"; }

mkdir -p "$WORK/stub" "$WORK/fake"
cd "$WORK/fake"
printf 'fake-openlex-binary-payload\n' > pkg.tar.gz
if command -v sha256sum >/dev/null; then SHA256=$(sha256sum pkg.tar.gz | cut -d' ' -f1); else SHA256=$(shasum -a 256 pkg.tar.gz | cut -d' ' -f1); fi
printf '%s  pkg.tar.gz\n' "$SHA256" > pkg.tar.gz.sha256
printf 'fake-bundle-bytes\n' > pkg.tar.gz.bundle

# stub curl: serve files from $WORK/fake regardless of URL path tail
cat > "$WORK/stub/curl" <<'STUB'
#!/usr/bin/env bash
out=""; url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    --proto) shift 2 ;;
    --tlsv1.2|-fsSL|-fsS|-fSL) shift ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
base=$(basename "$url")
src="$FAKE_DIR/$base"
[ -n "$out" ] && [ -f "$src" ] || exit 22
cp "$src" "$out"
STUB
chmod +x "$WORK/stub/curl"
# stub cosign: mode from env COSIGN_MODE (ok|fail)
cat > "$WORK/stub/cosign" <<'STUB'
#!/usr/bin/env bash
echo "stub cosign $*" >> "$COSIGN_LOG"
[ "${COSIGN_MODE:-ok}" = "ok" ] && exit 0 || { echo "stub cosign mismatch" >&2; exit 1; }
STUB
chmod +x "$WORK/stub/cosign"
# stub gh: `gh auth status` ok; attest mode from GH_MODE (ok|fail)
cat > "$WORK/stub/gh" <<'STUB'
#!/usr/bin/env bash
if [ "$1 $2" = "auth status" ]; then exit 0; fi
echo "stub gh $*" >> "$GH_LOG"
[ "${GH_MODE:-ok}" = "ok" ] && exit 0 || { echo "stub attestation mismatch" >&2; exit 1; }
STUB
chmod +x "$WORK/stub/gh"

run_fetch() {
  local desc="$1"; shift
  env -i PATH="$WORK/stub:/usr/bin:/bin" HOME="$WORK/home" FAKE_DIR="$WORK/fake" INSTALL_SH="$INSTALL_SH" \
    COSIGN_MODE="${COSIGN_MODE:-ok}" COSIGN_LOG="$WORK/cosign.log" \
    GH_MODE="${GH_MODE:-ok}" GH_LOG="$WORK/gh.log" \
    bash -c '
      set -uo pipefail
      REPO="N9394/openlex"; VERSION="9.9.9"
      BASE="https://example.invalid/v9.9.9"; PROTO="--proto =https --tlsv1.2"
      TMP=$(mktemp -d)
      if command -v sha256sum >/dev/null; then SHA="sha256sum"; else SHA="shasum -a 256"; fi
      say() { printf "%s\n" "$*"; }
      die() { printf "openlex install: %s\n" "$*" >&2; exit 1; }
      dim=""; reset=""
      # extract the real fetch() from install.sh
      eval "$(sed -n "/^fetch() {/,/^}/p" "$INSTALL_SH")"
      fetch pkg.tar.gz
      rm -rf "$TMP"
    ' 2>&1
}

export INSTALL_SH="$HERE/install.sh"

# 1) good cosign -> passes
COSIGN_MODE=ok GH_MODE=ok out=$(run_fetch good) && pass "good cosign+attestation installed" || fail "good case refused: $out"
echo "$out" | grep -q "sha256 matches" || fail "good case missing checksum ok: $out"

# 2) bad cosign -> die (fail-closed)
COSIGN_MODE=fail GH_MODE=ok out=$(run_fetch badcosign) && { fail "bad cosign was accepted: $out"; } || pass "bad cosign refused"
echo "$out" | grep -q "signature does not match" || fail "bad cosign refusal reason missing: $out"

# 3) bad gh attestation -> die
COSIGN_MODE=ok GH_MODE=fail out=$(run_fetch badgh) && { fail "bad attestation was accepted: $out"; } || pass "bad attestation refused"
echo "$out" | grep -q "attestation does not match" || fail "bad attestation refusal reason missing: $out"

# 4) tampered file (checksum mismatch) -> die before origin check
cp pkg.tar.gz pkg.tar.gz.bak; printf 'tampered\n' >> pkg.tar.gz
COSIGN_MODE=ok GH_MODE=ok out=$(run_fetch tampered) && { fail "tampered file installed: $out"; } || pass "tampered file refused"
echo "$out" | grep -q "checksum mismatch" || fail "tamper refusal reason missing: $out"
mv pkg.tar.gz.bak pkg.tar.gz

# 5) missing verifier (no cosign/gh on PATH) -> WARN-only, checksum still checked
mkdir -p "$WORK/stub-nover" && cp "$WORK/stub/curl" "$WORK/stub-nover/curl"
FAKE_DIR_OVERRIDE="$WORK/fake" out=$(
  env -i PATH="$WORK/stub-nover:/usr/bin:/bin" HOME="$WORK/home" FAKE_DIR="$WORK/fake" INSTALL_SH="$INSTALL_SH" \
    bash -c '
      set -uo pipefail
      REPO="N9394/openlex"; VERSION="9.9.9"
      BASE="https://example.invalid/v9.9.9"; PROTO="--proto =https --tlsv1.2"
      TMP=$(mktemp -d)
      if command -v sha256sum >/dev/null; then SHA="sha256sum"; else SHA="shasum -a 256"; fi
      say() { printf "%s\n" "$*"; }
      die() { printf "openlex install: %s\n" "$*" >&2; exit 1; }
      dim=""; reset=""
      eval "$(sed -n "/^fetch() {/,/^}/p" "$INSTALL_SH")"
      fetch pkg.tar.gz
      rm -rf "$TMP"
    ' 2>&1
) && pass "missing verifier documented WARN-only (checksum checked)" || fail "missing verifier must not die (WARN-only): $out"
echo "$out" | grep -q "Only the checksum was checked" || fail "missing-verifier WARN text missing: $out"

echo "ALL PASS: install.sh origin checks fail-closed (bad-sig/bad-attestation/tamper refused; missing verifier WARN-only)"
