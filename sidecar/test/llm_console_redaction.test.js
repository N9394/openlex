"use strict"
/**
 * G1/G2: llm.js console sinks must not leak raw provider/spend error messages.
 *
 * Sentinel proof (main@68327c3, 2026-12-18): both sinks leaked a planted
 * canary in err.message. This test pins the fix: safeErrMessage() redacts the
 * sentinel and the two llm.js sinks emit no raw err.message.
 *
 *   node --test sidecar/test/llm_console_redaction.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const path = require('path')

const { safeErrMessage, redactSecrets } = require('../src/providers/common')

const SENTINEL = 'SENTINEL_API_KEY_sk-LEAKTEST-99999'

test('safeErrMessage redacts planted sentinel and common key shapes', () => {
  const out = safeErrMessage(new Error('upstream fail ' + SENTINEL))
  assert.ok(!out.includes(SENTINEL), 'sentinel must not remain')
  assert.ok(!out.includes('LEAKTEST'), 'sentinel fragment must not remain')
  assert.ok(out.includes('[REDACTED]') || !out.includes('sk-'), 'secret shape must be redacted')

  // Bearer / sk- / JSON secret field patterns
  const out2 = safeErrMessage(new Error('HTTP 401 {"api_key":"sk-secret-ABCDEFGH12345678","msg":"bad"}'))
  assert.ok(!out2.includes('sk-secret-ABCDEFGH12345678'), 'sk-* must be redacted')
  assert.ok(!out2.includes('"sk-secret-ABCDEFGH12345678"'), 'json secret value must be redacted')

  const out3 = safeErrMessage(new Error('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secret.sig'))
  assert.ok(!out3.includes('eyJhbGciOiJIUzI1NiJ9.secret.sig'), 'bearer token must be redacted')

  // no-op on plain errors
  assert.strictEqual(safeErrMessage(new Error('timeout')), 'timeout')
  assert.strictEqual(safeErrMessage(null), 'error')
})

test('redactSecrets replaces exact known secret and patterns', () => {
  const key = 'my-very-secret-provider-key-1234'
  const out = redactSecrets(`failed: ${key} and ${key}`, [key])
  assert.strictEqual(out, 'failed: [REDACTED] and [REDACTED]')
})

test('G1 sink (llm.js provider fallback) does not leak sentinel to console.warn', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'llm.js'), 'utf8').split('\n')
  // Find the G1 sink line by content (line number may shift across main/stack).
  const idx = src.findIndex((l) => l.includes("console.warn(`[llm]") && l.includes('failed for'))
  assert.ok(idx >= 0, 'G1 console.warn line not found')
  const line77 = src[idx]
  assert.match(line77, /safeErrMessage\(err/, 'G1 line must use safeErrMessage(err)')

  const captured = []
  const orig = console.warn
  console.warn = (...a) => { captured.push(a.map(String).join(' ')) }
  try {
    const err = new Error('upstream fail ' + SENTINEL)
    const c = { provider: { id: 'p1' } }
    const cands = [{ provider: { id: 'p1' } }, { provider: { id: 'p2' } }]
    const i = 0, opts = { role: 'draft', phase: 'chat' }, kind = 'chat'
    // safeErrMessage is referenced by the source line; provide it in scope.
    const { safeErrMessage: safeErrMessageLocal } = require('../src/providers/common')
    // Evaluate the actual source line with the same local name.
    const fn = new Function('c', 'opts', 'kind', 'err', 'cands', 'i', 'safeErrMessage', line77)
    fn(c, opts, kind, err, cands, i, safeErrMessageLocal)
  } finally {
    console.warn = orig
  }
  const joined = captured.join('\n')
  assert.ok(!joined.includes(SENTINEL), `G1 leaked sentinel: ${joined}`)
  assert.ok(joined.includes('[llm] p1 failed for draft'), 'G1 still logs useful context')
  assert.ok(joined.includes('trying p2'), 'G1 still logs fallback target')
})

test('G2 sink (llm.js spend record) does not leak sentinel to console.warn', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'llm.js'), 'utf8').split('\n')
  // Find the spend-record catch line by content (line number may shift across main/stack).
  const idx = src.findIndex((l) => l.includes("console.warn('[spend] not recorded:'"))
  assert.ok(idx >= 0, 'G2 spend console.warn line not found')
  const line = src[idx]
  assert.match(line, /safeErrMessage\(err/, 'G2 line must use safeErrMessage(err)')

  const captured = []
  const orig = console.warn
  console.warn = (...a) => { captured.push(a.map(String).join(' ')) }
  try {
    const { safeErrMessage: safeErrMessageLocal } = require('../src/providers/common')
    // Stub require('./spend') to throw a sentinel-bearing error.
    const fakeRequire = (id) => {
      if (id === './spend') return { record: () => { throw new Error('db fail ' + SENTINEL) } }
      return require(id)
    }
    const p = { id: 'p1', model: 'm', local: false }
    const matter = 'm1'
    const r = { usage: null, content: 'hi', reasoning: '' }
    const messagesOut = [{ role: 'user', content: 'hi' }]
    const reservation = null
    const chars = (msgs) => msgs.reduce((n, m) => n + String(m.content || '').length, 0)
    const fn = new Function('require', 'p', 'matter', 'r', 'messagesOut', 'reservation', 'chars', 'safeErrMessage', line)
    fn(fakeRequire, p, matter, r, messagesOut, reservation, chars, safeErrMessageLocal)
  } finally {
    console.warn = orig
  }
  const joined = captured.join('\n')
  assert.ok(!joined.includes(SENTINEL), `G2 leaked sentinel: ${joined}`)
  assert.ok(joined.includes('[spend] not recorded:'), 'G2 still logs context')
})
