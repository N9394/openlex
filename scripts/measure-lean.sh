#!/usr/bin/env bash
# Reproducible leanness measurement for OpenLex (engine + CLI tarball).
# Run from repo root. Prints a small table; safe to run in CI.
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH=/opt/node22/bin:$PATH

echo "=== OpenLex lean measurement ==="
echo "node: $(node --version)"
echo "date: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
echo
echo "--- dependency counts ---"
echo "engine runtime deps: $(node -p "Object.keys(require('./sidecar/package.json').dependencies).length")"
echo "engine dev deps:     $(node -p "Object.keys(require('./sidecar/package.json').devDependencies||{}).length")"
echo "top-level node_modules dirs (engine): $(ls sidecar/node_modules 2>/dev/null | wc -l)"
echo
echo "--- sizes ---"
if [ -f dist/openlex-*.tar.gz ]; then
  ls -lh dist/openlex-*.tar.gz
fi
rm -rf /tmp/ol-measure && mkdir -p /tmp/ol-measure
bash scripts/package-cli.sh >/tmp/ol-measure/pkg.log 2>&1
tar -xzf dist/openlex-*.tar.gz -C /tmp/ol-measure
echo "tarball (compressed): $(du -h dist/openlex-*.tar.gz | cut -f1)"
echo "unpacked total:       $(du -sh /tmp/ol-measure/openlex-* | cut -f1)"
echo "engine node_modules:  $(du -sh /tmp/ol-measure/openlex-*/sidecar/node_modules | cut -f1)"
echo "pdfjs-dist:           $(du -sh /tmp/ol-measure/openlex-*/sidecar/node_modules/pdfjs-dist | cut -f1)"
echo "playwright-core:      $(du -sh /tmp/ol-measure/openlex-*/sidecar/node_modules/playwright-core 2>/dev/null | cut -f1)"
echo "file count (unpacked): $(find /tmp/ol-measure/openlex-* -type f | wc -l)"
echo
echo "--- startup / memory (engine, harness module) ---"
node -e "const t=Date.now(); require('./sidecar/src/harness'); console.log('harness require ms: '+(Date.now()-t))"
/usr/bin/time -v node -e "require('./sidecar/src/harness'); process.exit(0)" 2>&1 | grep -i "Maximum resident" | sed 's/^/  /'
echo "CLI cold start:"
/usr/bin/time -f "  real %e s" node sidecar/bin/openlex.js help >/dev/null 2>&1
echo
echo "--- check-cli-tarball ---"
bash scripts/check-cli-tarball.sh && echo "check-cli-tarball: PASS"
