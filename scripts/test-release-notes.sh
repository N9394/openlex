#!/usr/bin/env bash
# Tests the "Release notes from CHANGELOG.md" step of release.yml (draft
# release job) against fixture CHANGELOGs. The step body is extracted from
# the workflow itself — no transcribed copy to drift — dedented from the
# YAML block scalar, and run under `bash -e` (GitHub's default run shell)
# once per fixture in a scratch dir.
#
#   bash scripts/test-release-notes.sh
#
# Checks: a well-formed [VERSION] section extracts FULL (body only — stops
# at the next section; boilerplate appended) with exit 0, including when
# the section is the last heading in the file; version-missing, heading
# drift (no brackets / ### / v-prefix), an empty section, and a missing
# CHANGELOG.md all fail the step non-zero BEFORE the boilerplate append,
# so a draft release can never be created with stub or empty notes.
# RELEASE_YML overrides the workflow path (for fail-before reruns against
# a pristine copy).
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/.." && pwd)
RELEASE_YML=${RELEASE_YML:-$ROOT/.github/workflows/release.yml}
WORK=$(mktemp -d)
cleanup() { rm -rf "$WORK"; }
trap cleanup EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

# The awk line must be the first content line of the step's run block;
# if a future edit adds lines before it, extraction would silently skip
# them — fail loud here so the anchors get extended instead.
GAP=$(awk '
  /- name: Release notes from CHANGELOG.md/ { n=NR }
  /awk -v v=/ { print NR-n; exit }
' "$RELEASE_YML")
[ "$GAP" = "2" ] || fail "notes step has lines before the awk extraction (gap=$GAP, want 2); extend the extraction anchors in this script"

# Extract the notes step: from the awk line to the heredoc EOF line,
# dedented by the block scalar's 10-space indent.
STEP="$WORK/step.sh"
awk '
  /awk -v v=/ { grab=1 }
  grab { print }
  grab && /^[[:space:]]*EOF[[:space:]]*$/ { exit }
' "$RELEASE_YML" | sed 's/^          //' > "$STEP"
head -1 "$STEP" | grep -q '^awk ' || fail "step extraction did not start at the awk line ($RELEASE_YML)"
tail -1 "$STEP" | grep -q '^EOF$' || fail "step extraction did not end at the heredoc EOF"
bash -n "$STEP" || fail "extracted step does not parse"

FIX="$WORK/fixtures"
mkdir -p "$FIX"

cat > "$FIX/control.md" <<'MD'
# Changelog

## [9.9.9] 2026-01-01

- New control feature line.
- Second control line.

## [9.9.8] 2025-01-01

- Old section body marker.
MD

cat > "$FIX/last.md" <<'MD'
# Changelog

## [9.9.8] 2025-01-01

- Old section body marker.

## [9.9.9] 2026-01-01

- Tail section body.
MD

cat > "$FIX/nobrackets.md" <<'MD'
# Changelog

## 9.9.9 2026-01-01

- New control feature line.
MD

cat > "$FIX/h3.md" <<'MD'
# Changelog

### [9.9.9] 2026-01-01

- New control feature line.
MD

cat > "$FIX/vprefix.md" <<'MD'
# Changelog

## [v9.9.9] 2026-01-01

- New control feature line.
MD

cat > "$FIX/empty.md" <<'MD'
# Changelog

## [9.9.9] 2026-01-01

## [9.9.8] 2025-01-01

- Old section body marker.
MD

RC=0
DIR=""
run_shape() {
  # $1 name, $2 VERSION, $3 fixture path or MISSING
  local dir="$WORK/$1"
  mkdir -p "$dir"
  if [ "$3" != "MISSING" ]; then cp "$3" "$dir/CHANGELOG.md"; fi
  DIR="$dir"
  RC=0
  (cd "$dir" && VERSION="$2" GH_REPO="N9394/openlex" TAG="v$2" bash -eo pipefail "$STEP") \
    >"$dir/stdout.log" 2>"$dir/stderr.log" || RC=$?
  echo "shape $1: exit=$RC"
}

expect_rc() {
  # $1 name, $2 zero|nz
  if [ "$2" = "zero" ]; then
    [ "$RC" -eq 0 ] || fail "$1: expected exit 0, got $RC — $(cat "$DIR/stderr.log")"
  else
    [ "$RC" -ne 0 ] || fail "$1: expected non-zero exit, got 0"
  fi
  echo "ok: $1 exit $2 as expected"
}

assert_contains() {
  [ -f "$DIR/notes.md" ] || fail "$1: notes.md not created"
  grep -q "$2" "$DIR/notes.md" || fail "$1: notes.md missing '$2'"
}

assert_lacks() {
  if [ -f "$DIR/notes.md" ] && grep -q "$2" "$DIR/notes.md"; then
    fail "$1: notes.md unexpectedly contains '$2' (assert must fire before the boilerplate append)"
  fi
}

# Control: FULL extraction, stops at the next section, boilerplate appended.
run_shape control 9.9.9 "$FIX/control.md"
expect_rc control zero
assert_contains control "New control feature line."
assert_contains control "Second control line."
assert_lacks control "Old section body marker."
assert_contains control '\*\*Desktop app:\*\*'
echo "ok: control FULL + boilerplate"

# Section-is-last control: extraction runs to EOF.
run_shape last 9.9.9 "$FIX/last.md"
expect_rc last zero
assert_contains last "Tail section body."
assert_lacks last "Old section body marker."
assert_contains last '\*\*Desktop app:\*\*'
echo "ok: last-section FULL + boilerplate"

# Degrades: every shape must fail the step before any boilerplate lands.
run_shape version-missing 9.9.10 "$FIX/control.md"
expect_rc version-missing nz
if [ -f "$DIR/notes.md" ]; then assert_contains version-missing "OpenLex 9.9.10"; fi
assert_lacks version-missing '\*\*Desktop app:\*\*'

run_shape heading-nobrackets 9.9.9 "$FIX/nobrackets.md"
expect_rc heading-nobrackets nz
assert_lacks heading-nobrackets '\*\*Desktop app:\*\*'

run_shape heading-h3 9.9.9 "$FIX/h3.md"
expect_rc heading-h3 nz
assert_lacks heading-h3 '\*\*Desktop app:\*\*'

run_shape heading-vprefix 9.9.9 "$FIX/vprefix.md"
expect_rc heading-vprefix nz
assert_lacks heading-vprefix '\*\*Desktop app:\*\*'

run_shape empty-section 9.9.9 "$FIX/empty.md"
expect_rc empty-section nz
assert_lacks empty-section '\*\*Desktop app:\*\*'

run_shape missing-file 9.9.9 "MISSING"
expect_rc missing-file nz
assert_lacks missing-file '\*\*Desktop app:\*\*'

echo "PASS: release-notes step extracts FULL on controls and fails loud (pre-boilerplate) on every degrade shape"
