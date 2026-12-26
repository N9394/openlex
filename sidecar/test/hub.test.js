"use strict"
/**
 * hub.js — token + registry boundary (direct unit tests, sandboxed).
 * Run: LEXVAULT_DATA_DIR=<tmp> node --test sidecar/test/hub.test.js
 */
const { describe, it, before, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-hub-unit-'))
process.env.LEXVAULT_DATA_DIR = DATA

// Fresh require after DATA_DIR is set.
const hub = require(path.resolve(__dirname, '../src/hub.js'))

describe('hub token', () => {
  it('ensureToken mints a 0600 64-hex token and reuses it', () => {
    const a = hub.ensureToken()
    const b = hub.ensureToken()
    assert.equal(a, b)
    assert.equal(a.length, 64)
    assert.match(a, /^[a-f0-9]{64}$/)
    const st = fs.statSync(hub.TOKEN_PATH)
    if (process.platform !== 'win32') assert.equal((st.mode & 0o777).toString(8), '600')
  })

  it('ensureToken replaces a malformed existing token file instead of using it (#69)', () => {
    // A valid pre-seeded token must be respected.
    const seeded = 'b'.repeat(64)
    fs.writeFileSync(hub.TOKEN_PATH, seeded + '\n')
    assert.equal(hub.ensureToken(), seeded)
    assert.equal(fs.readFileSync(hub.TOKEN_PATH, 'utf8').trim(), seeded)
    // Malformed contents (corrupt, hand-edited, legacy, empty) must never
    // be returned as the shared secret: a fresh valid token replaces them.
    for (const garbage of ['not-a-token', '', '   ']) {
      fs.writeFileSync(hub.TOKEN_PATH, garbage)
      const fresh = hub.ensureToken()
      assert.match(fresh, /^[a-f0-9]{64}$/, `garbage ${JSON.stringify(garbage)} must not be used as the secret`)
      assert.equal(fs.readFileSync(hub.TOKEN_PATH, 'utf8').trim(), fresh)
    }
    if (process.platform !== 'win32') {
      // A malformed file pre-created with loose permissions must not keep
      // them around the fresh secret (write mode is ignored for existing files).
      fs.writeFileSync(hub.TOKEN_PATH, 'garbage')
      fs.chmodSync(hub.TOKEN_PATH, 0o644)
      hub.ensureToken()
      assert.equal((fs.statSync(hub.TOKEN_PATH).mode & 0o777).toString(8), '600')
    }
  })

  it('tokenOk accepts correct Bearer and rejects missing/wrong/short/non-Bearer', () => {
    const tok = hub.ensureToken()
    const mk = (auth) => ({ headers: auth === undefined ? {} : { authorization: auth } })
    assert.equal(hub.tokenOk(mk(undefined)), false)
    assert.equal(hub.tokenOk(mk('Bearer ' + '0'.repeat(64))), false)
    assert.equal(hub.tokenOk(mk('Bearer abc')), false)
    assert.equal(hub.tokenOk(mk('Basic ' + tok)), false)
    assert.equal(hub.tokenOk(mk('Bearer ' + tok)), true)
    assert.equal(hub.tokenOk(mk('Bearer   ' + tok + '  ')), true)
  })

  it('tokenOk rejects wrong-length token (timing-safe path guard)', () => {
    const tok = hub.ensureToken()
    const mk = (auth) => ({ headers: { authorization: auth } })
    assert.equal(hub.tokenOk(mk('Bearer ' + tok.slice(0, 63))), false)
    assert.equal(hub.tokenOk(mk('Bearer ' + tok + 'aa')), false)
  })
})

describe('hub registry + events', () => {
  it('register/readReg round-trip and peers reflect running app', () => {
    hub.register({ url: 'http://127.0.0.1:18001', version: 'test' })
    const reg = hub.readReg(hub.SIDECAR_REG)
    assert.equal(reg.url, 'http://127.0.0.1:18001')
    assert.equal(reg.pid, process.pid)
    assert.equal(typeof reg.startedAt, 'string')
    // peers() reads app reg; no app reg written -> running false
    const p = hub.peers()
    assert.equal(p.app.running, false)
    assert.deepEqual(p.subscribers, [])
  })

  it('publish/subscribe/ack delivers insert-text, replays to late subscriber, ack drops it', async () => {
    // publish insert-text (valid)
    const ev = hub.publish('insert-text', { text: 'hello', source: 'test' }, 'app')
    assert.equal(ev.type, 'insert-text')
    assert.equal(ev.data.text, 'hello')
    assert.equal(typeof ev.id, 'string')

    // late subscriber gets replay (not the sender)
    const chunks = []
    const res = { writeHead() {}, write(c) { chunks.push(String(c)) }, on() {} }
    let close1
    const req = { on(ev, fn) { if (ev === 'close') close1 = fn } }
    hub.subscribe(req, res, 'word')
    assert.equal(chunks.some((c) => c.includes('"type":"hello"')), true)
    assert.equal(chunks.some((c) => c.includes('"type":"insert-text"')), true)
    close1() // clear interval + remove subscriber

    // ack removes it; a new subscriber should not see it replayed
    hub.ack(ev.id)
    const chunks2 = []
    const res2 = { writeHead() {}, write(c) { chunks2.push(String(c)) }, on() {} }
    let close2
    const req2 = { on(ev, fn) { if (ev === 'close') close2 = fn } }
    hub.subscribe(req2, res2, 'word2')
    assert.equal(chunks2.some((c) => c.includes('"type":"insert-text"')), false)
    close2()
  })

  it('publish rejects unknown event type and invalid insert-text', () => {
    assert.throws(() => hub.publish('nope', {}, 'app'), /unknown hub event/)
    assert.throws(() => hub.publish('insert-text', { text: '' }, 'app'), /needs text/)
    assert.throws(() => hub.publish('insert-text', { text: 'x'.repeat(200001) }, 'app'), /too large/)
  })
})
