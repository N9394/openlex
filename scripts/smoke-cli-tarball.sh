#!/usr/bin/env bash
# Smoke-test a CLI tarball built by scripts/package-cli.sh by running the
# shipped engine on real documents: PDF text layer, DOCX zip read, EML ingest.
# check-cli-tarball.sh proves files are present/absent; this proves the kept
# runtime actually works, so a future trim cannot delete a transitive file
# that only breaks at use time.
#
#   scripts/smoke-cli-tarball.sh [dist/openlex-<version>.tar.gz]
set -euo pipefail
cd "$(dirname "$0")/.."
VERSION=$(node -p "require('./sidecar/package.json').version")
TARBALL="${1:-dist/openlex-${VERSION}.tar.gz}"
NAME=$(basename "$TARBALL" .tar.gz)
FIXTURES="$PWD/sidecar/test/fixtures"
fail() { echo "FAIL: $*" >&2; exit 1; }

[ -f "$TARBALL" ] || fail "$TARBALL not found (run scripts/package-cli.sh first)"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
tar -xzf "$TARBALL" -C "$TMP"
ROOT="$TMP/$NAME"
[ -d "$ROOT" ] || fail "tarball does not contain $NAME/"

# The engine serves these as the Word/Outlook pane; they are not code.
for f in add-in/taskpane.html add-in/manifest.xml add-in/assets/icon-32.png; do
  [ -f "$ROOT/$f" ] || fail "$f missing from the tarball"
done
echo "ok   add-in pane assets present"

cat > "$TMP/smoke.js" <<'JS'
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')

const [root, fixtures] = process.argv.slice(2)
const assert = require('assert')

// A minimal one-page PDF with a real text layer, so the smoke needs no binary
// fixture and still exercises pdf.js parsing, the worker and text extraction.
function buildPdf(text) {
  const content = `BT /F1 24 Tf 72 720 Td (${text}) Tj ET\n`
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}endstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  let out = '%PDF-1.4\n'
  const offsets = []
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out))
    out += `${i + 1} 0 obj\n${body}\nendobj\n`
  })
  const xref = Buffer.byteLength(out)
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const off of offsets) out += `${String(off).padStart(10, '0')} 00000 n \n`
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(out, 'latin1')
}

async function main() {
  const pdfFile = path.join(os.tmpdir(), `openlex-smoke-${process.pid}.pdf`)
  fs.writeFileSync(pdfFile, buildPdf('Hello OpenLex smoke 2026'))
  try {
    const { pdfText } = require(path.join(root, 'sidecar/src/pdf_text.js'))
    const pdf = await pdfText(pdfFile, { ocr: false })
    assert.ok(pdf.includes('Hello OpenLex smoke 2026'), `PDF text missing: ${JSON.stringify(pdf)}`)

    const { docxText } = require(path.join(root, 'sidecar/src/docx_text.js'))
    const docx = await docxText(path.join(fixtures, 'injection/hidden-white-text.docx'))
    assert.ok(/FRAMEWORK SUPPLY AGREEMENT/.test(docx), 'DOCX body missing')

    const { readDocument } = require(path.join(root, 'sidecar/src/read.js'))
    const eml = await readDocument({ file: path.join(fixtures, 'injection/en-email-injection.eml') })
    assert.ok(eml.text.includes('NDA countersignature copy'), 'EML subject missing')
  } finally {
    fs.rmSync(pdfFile, { force: true })
  }
}
main().catch((e) => { console.error(e); process.exit(1) })
JS
node "$TMP/smoke.js" "$ROOT" "$FIXTURES" || fail "runtime smoke failed (PDF/DOCX/EML)"
echo "ok   runtime smoke: PDF text layer, DOCX, EML"

"$ROOT/openlex" help >/dev/null || fail "./openlex help failed"
echo "ok   ./openlex help runs"
echo "PASS $TARBALL"
