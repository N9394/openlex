"use strict"
/**
 * Local API boundary (P0 security audit slice, a6fc3206f40f).
 * Pins the desktop LLM proxy listener properties that are visible in source:
 * loopback-only bind and bounded request-body buffering.
 */
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const path = require('path')

const SRC = fs.readFileSync(path.join(__dirname, '..', 'sidecars', 'supervisor.js'), 'utf8')

test('llm proxy listens on 127.0.0.1 only', () => {
  assert.match(SRC, /listen\(PORTS\.llm,\s*'127\.0\.0\.1'/)
})

test('llm proxy buffers request bodies with a size limit (both chat paths)', () => {
  const limits = SRC.match(/body too large/g) || []
  assert.ok(limits.length >= 2, `expected >=2 body-limit guards, got ${limits.length}`)
  assert.match(SRC, /5 \* 1024 \* 1024/)
})

test('llm proxy validates requests via requestGuard', () => {
  assert.match(SRC, /requestGuard\.check\(req/)
  assert.match(SRC, /require\('\.\/request_guard'\)/)
})
