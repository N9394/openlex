"use strict"
/**
 * Hub direct behaviour tests: token creation/permissions, bearer-token
 * auth (timing-safe), event publish/ack invariants, and replay.
 * Previously hub.js had 0 direct tests (only indirect exercise via
 * loopback/server boot).
 *
 *   node --test test/hub.test.js
 */
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

function freshHub() {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-hub-'))
  process.env.LEXVAULT_DATA_DIR = data
  for (const k of Object.keys(require.cache)) {
    if (k.includes('/src/hub.js') || k.includes('/src/config.js')) delete require.cache[k]
  }
  const hub = require('../src/hub')
  return { hub, data }
}

function cleanup(data) {
  try { fs.rmSync(data, { recursive: true, force: true }) } catch { /* gone */ }
  for (const k of Object.keys(require.cache)) {
    if (k.includes('/src/hub.js') || k.includes('/src/config.js')) delete require.cache[k]
  }
}

test('ensureToken creates a 0600 64-hex token and is stable', () => {
  const { hub, data } = freshHub()
  try {
    const t1 = hub.ensureToken()
    assert.match(t1, /^[a-f0-9]{64}$/)
    const stat = fs.statSync(hub.TOKEN_PATH)
    assert.strictEqual(stat.mode & 0o777, 0o600)
    const t2 = hub.ensureToken()
    assert.strictEqual(t2, t1, 'token is stable once created')
    assert.strictEqual(fs.readFileSync(hub.TOKEN_PATH, 'utf8').trim(), t1)
  } finally { cleanup(data) }
})

test('tokenOk accepts the correct bearer and rejects wrong/missing/malformed', () => {
  const { hub, data } = freshHub()
  try {
    const tok = hub.ensureToken()
    const ok = (auth) => hub.tokenOk({ headers: { authorization: auth } })
    assert.strictEqual(ok(`Bearer ${tok}`), true)
    assert.strictEqual(ok('Bearer ' + '0'.repeat(64)), false)
    assert.strictEqual(ok('Bearer ' + tok + 'x'), false)
    assert.strictEqual(ok('Basic ' + tok), false)
    assert.strictEqual(ok(''), false)
    assert.strictEqual(ok(undefined), false)
    assert.strictEqual(hub.tokenOk({ headers: {} }), false)
  } finally { cleanup(data) }
})

test('publish rejects unknown event type', () => {
  const { hub, data } = freshHub()
  try {
    assert.throws(() => hub.publish('pwned', {}), /unknown hub event/)
  } finally { cleanup(data) }
})

test('publish rejects empty and oversized insert-text', () => {
  const { hub, data } = freshHub()
  try {
    assert.throws(() => hub.publish('insert-text', { text: '' }), /insert-text needs text/)
    assert.throws(() => hub.publish('insert-text', { text: '   ' }), /insert-text needs text/)
    assert.throws(() => hub.publish('insert-text', {}), /insert-text needs text/)
    assert.throws(() => hub.publish('insert-text', { text: 'x'.repeat(200001) }), /insert-text too large/)
    const ev = hub.publish('insert-text', { text: 'ok' }, 'app')
    assert.strictEqual(ev.type, 'insert-text')
    assert.strictEqual(ev.data.text, 'ok')
  } finally { cleanup(data) }
})

test('insert-text is replayed to a late subscriber and ack drops it; other events are not replayed', () => {
  const { hub, data } = freshHub()
  try {
    const ev = hub.publish('insert-text', { text: 'hello' }, 'app')
    hub.publish('provider-changed', {}, 'app') // not an insert-text -> not replayed

    const writes = []
    const res = { writeHead() {}, write(chunk) { writes.push(String(chunk)) } }
    const req = { on() {} }
    hub.subscribe(req, res, 'pane')
    // hello + replayed insert-text only
    const payloads = writes.filter(w => w.startsWith('data: ')).map(w => JSON.parse(w.slice(6)))
    assert.deepStrictEqual(payloads.map(p => p.type), ['hello', 'insert-text'])
    assert.strictEqual(payloads[1].data.text, 'hello')

    hub.ack(ev.id)
    const writes2 = []
    const res2 = { writeHead() {}, write(chunk) { writes2.push(String(chunk)) } }
    hub.subscribe({ on() {} }, res2, 'pane')
    const payloads2 = writes2.filter(w => w.startsWith('data: ')).map(w => JSON.parse(w.slice(6)))
    assert.deepStrictEqual(payloads2.map(p => p.type), ['hello'], 'acked insert-text is not replayed')
  } finally { cleanup(data) }
})

test('publish does not echo to the sender but delivers to others', () => {
  const { hub, data } = freshHub()
  try {
    const a = []
    const b = []
    const mk = (bucket) => ({ writeHead() {}, write(chunk) { bucket.push(String(chunk)) } })
    hub.subscribe({ on() {} }, mk(a), 'app')
    hub.subscribe({ on() {} }, mk(b), 'pane')
    hub.publish('policy-changed', {}, 'app')
    const typesA = a.filter(w => w.startsWith('data: ')).map(w => JSON.parse(w.slice(6)).type)
    const typesB = b.filter(w => w.startsWith('data: ')).map(w => JSON.parse(w.slice(6)).type)
    assert.deepStrictEqual(typesA, ['hello'])
    assert.deepStrictEqual(typesB, ['hello', 'policy-changed'])
  } finally { cleanup(data) }
})
