#!/usr/bin/env bash
# Reproduce the GitHub-runner condition for the Electron journey locally, one
# factor at a time (OPENLEX-JOURNEY-RUNNER-MIMIC-LOCAL-V1).
#
# The window-load stall is CI-only (local 5/5 pass), so every hypothesis
# currently costs a 3-OS CI run. Each set below adds exactly one factor to the
# previous one; 5 repeats per set; the journey command never changes. A set
# that reproduces the stall locally makes the whole class testable here; a set
# that does not rules its factor out with a recorded count.
#
# Fixed before the first run: factor order, repeats (5), timeout (120 s), and
# the failure signature ("page load: failed" or a ✘ repeat).
#
#   bash e2e/repro-ci.sh            # runs all sets, prints one line per set
#   REPEATS=5 bash e2e/repro-ci.sh
#   OUT_DIR=/tmp/mimic bash e2e/repro-ci.sh
set -u
cd "$(dirname "$0")/.." || exit 1 # desktop/electron
export PATH="${NODE_BIN_DIR:-/opt/node22/bin}:$PATH"
REPEATS="${REPEATS:-5}"
TIMEOUT="${TIMEOUT:-120000}"
OUT="${OUT_DIR:-$(mktemp -d -t journey-mimic-XXXXXX)}"
mkdir -p "$OUT"
echo "logs: $OUT  repeats: $REPEATS  timeout: $TIMEOUT ms"

# run NAME [env assignments / prefix command...] -- the journey is appended.
run_set() {
  local name="$1"; shift
  local log="$OUT/$name.log"
  : >"$log"
  local i rc
  for i in $(seq 1 "$REPEATS"); do
    "$@" xvfb-run -a npx playwright test e2e/journey.spec.mjs --timeout="$TIMEOUT" >>"$log" 2>&1
    rc=$?
    echo "repeat $i rc=$rc" >>"$log"
  done
  local pass fail loadfail
  pass=$(grep -c '  ✓ ' "$log")
  fail=$(grep -c '  ✘ ' "$log")
  loadfail=$(grep -c 'page load: failed' "$log")
  printf '%-16s repeats=%s pass=%s fail=%s page_load_failed=%s\n' "$name" "$REPEATS" "$pass" "$fail" "$loadfail"
}

# A: this box, xvfb only (the local control that already passes 5/5).
run_set baseline

# B: + CI=true (the CI logging path and any CI branch in the harness).
run_set ci env CI=true

# C: + fresh HOME (no ~/.config, no Electron cache from earlier runs).
FRESH_HOME_C=$(mktemp -d -t mimic-home-XXXXXX)
run_set ci-fresh-home env CI=true HOME="$FRESH_HOME_C"

# D: + 2 CPUs (a GitHub runner's core count), same fresh HOME.
FRESH_HOME_D=$(mktemp -d -t mimic-home-XXXXXX)
run_set ci-fresh-home-2cpu env CI=true HOME="$FRESH_HOME_D" taskset -c 0,1

# E: + no proxy variables (the harness already launches Electron with
#    --no-proxy-server; this removes them from the test process too).
FRESH_HOME_E=$(mktemp -d -t mimic-home-XXXXXX)
run_set ci-fresh-home-2cpu-noproxy env -u HTTP_PROXY -u HTTPS_PROXY -u http_proxy -u https_proxy CI=true HOME="$FRESH_HOME_E" taskset -c 0,1

# F: + a fresh client build from this branch. CI builds desktop/client before
#    running; the local dist/ can be older than the source it claims to be.
(
  cd ../client && npm run build
) >>"$OUT/client-build.log" 2>&1 || { echo "client build FAILED, see $OUT/client-build.log"; exit 1; }
FRESH_HOME_F=$(mktemp -d -t mimic-home-XXXXXX)
run_set ci-fresh-home-2cpu-noproxy-rebuilt env -u HTTP_PROXY -u HTTPS_PROXY -u http_proxy -u https_proxy CI=true HOME="$FRESH_HOME_F" taskset -c 0,1

echo "done: compare sets; a set with page_load_failed>0 reproduces the CI signature"
