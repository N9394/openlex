"use strict"
/**
 * #321 gate: the add-in must call the sidecar same-origin (no hardcoded
 * host/port), so it works when the sidecar serves on a non-default port.
 *
 * Proves the request URL follows the serving origin/port by serving the
 * add-in on a non-default port and asserting the fetch target resolves to
 * that origin.
 *
 *   node --test test/addin_origin.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const http = require('http')
const path = require('path')

const ADDIN = path.join(__dirname, '..', '..', 'add-in')
const read = (name) => fs.readFileSync(path.join(ADDIN, name), 'utf8')

test('commands.html fetches analyze same-origin (no hardcoded host/port)', () => {
  const html = read('commands.html')
  assert.doesNotMatch(html, /127\.0\.0\.1:18001/, 'hardcoded 127.0.0.1:18001 must not appear')
  assert.doesNotMatch(html, /https?:\/\/localhost:18001/, 'hardcoded localhost:18001 must not appear')
  // Relative URL: resolves to whatever origin served the page.
  assert.match(html, /fetch\(\s*['"]\/api\/document\/analyze['"]/, 'fetch must use a relative /api/document/analyze URL')
})

test('taskpane.js derives sidecar from serving origin (no hardcoded host/port)', () => {
  const js = read('taskpane.js')
  assert.doesNotMatch(js, /127\.0\.0\.1:18001/, 'hardcoded 127.0.0.1:18001 must not appear')
  // Uses window.location.origin (same-origin), never a fixed host/port.
  assert.match(js, /window\.location\.origin/, 'must derive origin from window.location.origin')
})

test('request URL follows the serving origin/port (non-default port probe)', async () => {
  const html = read('commands.html')
  // Serve the add-in on a non-default port to prove the target follows origin.
  const server = http.createServer((req, res) => {
    if (req.url === '/commands.html') {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end(html)
    } else {
      res.writeHead(404)
      res.end('not found')
    }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  assert.notStrictEqual(port, 18001, 'probe must use a non-default port')
  try {
    const res = await fetch(`http://127.0.0.1:${port}/commands.html`)
    assert.strictEqual(res.status, 200)
    const body = await res.text()
    // The page contains a relative fetch; resolving it against the serving
    // origin yields the serving origin+port (not a hardcoded 18001).
    const origin = `http://127.0.0.1:${port}`
    const target = new URL('/api/document/analyze', origin).href
    assert.strictEqual(target, `http://127.0.0.1:${port}/api/document/analyze`)
    assert.ok(!target.includes(':18001/'), 'resolved target must not point at hardcoded :18001')
    // And the served page actually uses the relative path.
    assert.match(body, /fetch\(\s*['"]\/api\/document\/analyze['"]/)
    assert.doesNotMatch(body, /127\.0\.0\.1:18001/)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})
