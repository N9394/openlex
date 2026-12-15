#!/usr/bin/env bash
# Tests `install.sh` (default CLI path) against a fake release served from
# this computer (no network, no real release). Complements
# test-install-app.sh which covers only the --app path.
#
#   bash scripts/test-install-cli.sh
#
# Checks: good tarball installs + links and the launcher runs; SHA256SUMS-only
# fallback works; checksum mismatch / missing checksums stop the install and
# leave PREFIX untouched; a .bundle present with a failing cosign stub is
# refused and nothing is installed; a .bundle present with a passing cosign
# stub installs and logs the origin check. No real cosign/gh/network.
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
V=9.9.9
WORK=$(mktemp -d)
PORT=${PORT:-8766}
SERVER=""
cleanup() { [ -n "$SERVER" ] && kill "$SERVER" 2>/dev/null || true; rm -rf "$WORK"; }
trap cleanup EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
if command -v sha256sum >/dev/null; then SHA="sha256sum"; else SHA="shasum -a 256"; fi

NAME="openlex-$V"
TAR="$NAME.tar.gz"

make_tar() {
  local out="$1"
  local root="$WORK/build/$NAME"
  rm -rf "$WORK/build"
  mkdir -p "$root"
  # Minimal layout the installer expects: tar extracts to PREFIX/versions/$NAME
  # and links PREFIX/current/openlex -> $NAME/openlex.
  cat > "$root/openlex" <<'LAUNCH'
#!/usr/bin/env bash
if [ "${1:-}" = "help" ]; then echo "openlex $V-test help"; exit 0; fi
echo "openlex stub"
LAUNCH
  sed -i "s/\$V-test/$V-test/g" "$root/openlex" 2>/dev/null || \
    perl -0 -i -pe "s/\\\$V-test/$V-test/g" "$root/openlex"
  chmod +x "$root/openlex"
  mkdir -p "$root/sidecar"
  echo '{"name":"openlex-sidecar"}' > "$root/sidecar/package.json"
  tar -czf "$out" -C "$WORK/build" "$NAME"
}

mkdir -p "$WORK/good" "$WORK/sums" "$WORK/bad" "$WORK/missing" \
         "$WORK/nobundle" "$WORK/bundle-bad" "$WORK/bundle-ok" "$WORK/bundle-notool" \
         "$WORK/allow-unverified" "$WORK/home" "$WORK/bin" "$WORK/prefix"

GOOD="$WORK/good/$TAR"
make_tar "$GOOD"

# good: per-file sha256 + bundle (verified by passing cosign stub) -> installs
printf 'bundle' > "$WORK/good/$TAR.bundle"
(cd "$WORK/good" && $SHA "$TAR" > "$TAR.sha256")

# sums-only: SHA256SUMS + bundle, no per-file .sha256 -> installs (checksum fallback)
cp "$GOOD" "$WORK/sums/$TAR"
printf 'bundle' > "$WORK/sums/$TAR.bundle"
(cd "$WORK/sums" && $SHA "$TAR" >> SHA256SUMS)

# bad: tar bytes differ, but published per-file checksum is for the good tar (no bundle needed; checksum fails first)
cp "$GOOD" "$WORK/bad/$TAR"
printf 'tampered' >> "$WORK/bad/$TAR"
(cd "$WORK/bad" && $SHA "$WORK/good/$TAR" | sed "s|$WORK/good/||" > "$TAR.sha256")

# missing: tar present but no checksum file and no SHA256SUMS
cp "$GOOD" "$WORK/missing/$TAR"

# nobundle: checksum present but no .bundle -> must refuse (fail-closed origin)
cp "$GOOD" "$WORK/nobundle/$TAR"
(cd "$WORK/nobundle" && $SHA "$TAR" > "$TAR.sha256")

# bundle-notool: bundle present but no usable cosign/gh on PATH -> must refuse
cp "$GOOD" "$WORK/bundle-notool/$TAR"
printf 'bundle' > "$WORK/bundle-notool/$TAR.bundle"
(cd "$WORK/bundle-notool" && $SHA "$TAR" > "$TAR.sha256")

# allow-unverified: no bundle, but OPENLEX_ALLOW_UNVERIFIED=1 -> installs with warning
cp "$GOOD" "$WORK/allow-unverified/$TAR"
(cd "$WORK/allow-unverified" && $SHA "$TAR" > "$TAR.sha256")

# bundle-bad / bundle-ok: good tar + good checksum + a .bundle (content irrelevant; cosign stub decides)
cp "$GOOD" "$WORK/bundle-bad/$TAR"
printf 'bundle' > "$WORK/bundle-bad/$TAR.bundle"
(cd "$WORK/bundle-bad" && $SHA "$TAR" > "$TAR.sha256")
cp "$GOOD" "$WORK/bundle-ok/$TAR"
printf 'bundle' > "$WORK/bundle-ok/$TAR.bundle"
(cd "$WORK/bundle-ok" && $SHA "$TAR" > "$TAR.sha256")

(cd "$WORK" && exec python3 -m http.server "$PORT" --bind 127.0.0.1 >"$WORK/http.log" 2>&1) &
SERVER=$!
for _ in $(seq 1 50); do curl -fsS "http://127.0.0.1:$PORT/" >/dev/null 2>&1 && break; sleep 0.2; done

fresh_prefix() {
  local n="$1"
  PFX="$WORK/prefix/$n"; BDIR="$WORK/bin/$n"
  rm -rf "$PFX" "$BDIR"; mkdir -p "$PFX" "$BDIR"
}

# Hermetic base PATH: system tools but no real cosign/gh (the bundle cases
# inject their own cosign stub). Built from common bin dirs.
CLEANBIN="$WORK/cleanbin"
mkdir -p "$CLEANBIN"
for bindir in /usr/bin /bin /usr/sbin /sbin /opt/node22/bin; do
  [ -d "$bindir" ] || continue
  for f in "$bindir"/*; do
    [ -x "$f" ] || continue
    base=$(basename "$f")
    [ "$base" = cosign ] && continue
    [ "$base" = gh ] && continue
    [ -e "$CLEANBIN/$base" ] || ln -sf "$f" "$CLEANBIN/$base"
  done
done
# Prefer node >= 20.
[ -x /opt/node22/bin/node ] && ln -sf /opt/node22/bin/node "$CLEANBIN/node"
# CI runners install node via setup-node outside the dirs above (e.g.
# hostedtoolcache), so fall back to the node already on PATH.
if [ ! -e "$CLEANBIN/node" ] && command -v node >/dev/null 2>&1; then
  ln -sf "$(command -v node)" "$CLEANBIN/node"
fi

run_install() { # run_install DIR [stub-dir-or-empty] [extra env K=V ...]
  local dir="$1"; shift
  local ppath="${1:-}"; shift || true
  local pathenv="$CLEANBIN"
  if [ -n "$ppath" ]; then pathenv="$ppath:$CLEANBIN"; fi
  env -i HOME="$WORK/home" PATH="$pathenv" TERM="${TERM:-dumb}" \
    OPENLEX_VERSION=$V OPENLEX_RELEASE_URL="http://127.0.0.1:$PORT/$dir" \
    OPENLEX_HOME="$PFX" OPENLEX_BIN_DIR="$BDIR" "$@" \
    bash "$HERE/install.sh" 2>&1 | tee "$WORK/$dir.log"
  return "${PIPESTATUS[0]}"
}


assert_clean_prefix() {
  local label="$1"
  [ ! -e "$PFX/current" ] || fail "$label: current symlink created despite failure"
  [ ! -e "$PFX/versions/$NAME" ] || fail "$label: version dir created despite failure"
  [ ! -e "$BDIR/openlex" ] || fail "$label: launcher linked despite failure"
}

# Reusable cosign stub (proves the installer gates on cosign exit code).
make_cosign_stub() {
  local dir="$1" rc="$2"
  mkdir -p "$dir"
  cat > "$dir/cosign" <<COS
#!/usr/bin/env bash
echo "cosign stub rc=$rc" >&2
exit $rc
COS
  chmod +x "$dir/cosign"
}

echo "== good tarball (sha256 + signed bundle + passing cosign) installs and links"
fresh_prefix good
STUB_OK="$WORK/stub-ok"; make_cosign_stub "$STUB_OK" 0
run_install good "$STUB_OK" || fail "install failed"
grep -q "sha256 matches" "$WORK/good.log" || fail "no checksum message"
grep -q "signature (cosign)" "$WORK/good.log" || fail "no cosign-origin message"
[ -L "$PFX/current" ] || fail "current symlink missing"
[ -x "$BDIR/openlex" ] || fail "launcher missing"
"$BDIR/openlex" help | grep -q "$V-test" || fail "installed launcher did not run"

echo "== SHA256SUMS-only fallback + signed bundle installs"
fresh_prefix sums
run_install sums "$STUB_OK" || fail "install (SHA256SUMS) failed"
grep -q "sha256 matches" "$WORK/sums.log" || fail "no checksum message (SHA256SUMS)"
grep -q "signature (cosign)" "$WORK/sums.log" || fail "no cosign-origin message (SHA256SUMS)"
[ -x "$BDIR/openlex" ] || fail "launcher missing (SHA256SUMS)"

echo "== checksum mismatch stops install before bundle/origin and leaves PREFIX untouched"
fresh_prefix bad
if run_install bad "$STUB_OK"; then fail "install went ahead despite checksum mismatch"; fi
grep -q "checksum mismatch" "$WORK/bad.log" || fail "no mismatch message"
assert_clean_prefix "mismatch"

echo "== missing checksum sources stops install"
fresh_prefix missing
if run_install missing "$STUB_OK"; then fail "install went ahead with no checksum"; fi
grep -q "checksum download failed" "$WORK/missing.log" || fail "no missing-checksum message"
assert_clean_prefix "missing checksum"

echo "== no signature bundle is refused (fail-closed) and leaves PREFIX untouched"
fresh_prefix nobundle
if run_install nobundle "$STUB_OK"; then fail "install went ahead without signature bundle"; fi
grep -q "no signature bundle" "$WORK/nobundle.log" || fail "no missing-bundle message"
assert_clean_prefix "no bundle"

echo "== bundle present but no usable cosign/gh is refused (fail-closed)"
fresh_prefix bundle-notool
if run_install bundle-notool ""; then fail "install went ahead with no verification tool"; fi
grep -q "could not be verified" "$WORK/bundle-notool.log" || fail "no no-tool message"
assert_clean_prefix "no tool"

echo "== OPENLEX_ALLOW_UNVERIFIED=1 installs with an explicit warning (no bundle)"
fresh_prefix allow-unverified
run_install allow-unverified "" OPENLEX_ALLOW_UNVERIFIED=1 || fail "ALLOW_UNVERIFIED install failed"
grep -q "WARNING: .*installed WITHOUT origin verification" "$WORK/allow-unverified.log" || fail "no unverified warning"
[ -x "$BDIR/openlex" ] || fail "launcher missing (ALLOW_UNVERIFIED)"

echo "== .bundle present + failing cosign stub is refused"
fresh_prefix bundle-bad
STUB_BAD="$WORK/stub-bad"; make_cosign_stub "$STUB_BAD" 1
if run_install bundle-bad "$STUB_BAD"; then fail "install went ahead despite cosign failure"; fi
grep -q "signature does not match" "$WORK/bundle-bad.log" || fail "no cosign-failure message"
assert_clean_prefix "bad cosign"

echo "== .bundle present + passing cosign stub installs and logs origin"
fresh_prefix bundle-ok
run_install bundle-ok "$STUB_OK" || fail "install failed with passing cosign stub"
grep -q "signature (cosign)" "$WORK/bundle-ok.log" || fail "no cosign-success message"
[ -x "$BDIR/openlex" ] || fail "launcher missing after cosign-ok install"

echo "OK: install.sh CLI path"
