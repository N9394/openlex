'use strict'
/**
 * Listener census (P0 local API boundary): every `listen(` in the sidecar and
 * the desktop supervisor must be an entry in the inventory. A new listener
 * fails this test until it has been reviewed for bind host, port, auth and TLS.
 *
 *   node --test sidecar/test/listener-census.test.js
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '..', '..')
const ROOTS = [
  path.join(ROOT, 'sidecar', 'src'),
  path.join(ROOT, 'desktop', 'electron', 'sidecars'),
]

function walk(dir) {
  const out = []
  for (const name of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, name.name)
    if (name.isDirectory()) out.push(...walk(p))
    else if (name.name.endsWith('.js')) out.push(p)
  }
  return out
}

function listeners() {
  const found = []
  for (const root of ROOTS) {
    for (const file of walk(root)) {
      const rel = path.relative(ROOT, file).replace(/\\/g, '/')
      const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/)
      lines.forEach((line, i) => {
        if (/\.listen\s*\(/.test(line)) found.push({ file: rel, line: i + 1, text: line.trim() })
      })
    }
  }
  return found.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)
}

const EXPECTED = [
  { file: 'desktop/electron/sidecars/supervisor.js', line: 584 },
  { file: 'sidecar/src/connectors/oauth.js', line: 225 },
  { file: 'sidecar/src/server.js', line: 1979 },
]

test('listener census: every listener is registered and binds loopback', () => {
  const found = listeners()
  assert.deepStrictEqual(found.map(({ file, line }) => ({ file, line })), EXPECTED)
  for (const l of found) {
    assert.match(l.text, /127\.0\.0\.1/, `${l.file}:${l.line} must bind 127.0.0.1`)
    assert.ok(!/0\.0\.0\.0/.test(l.text), `${l.file}:${l.line} must not bind all interfaces`)
  }
})
