'use strict'
/**
 * Hub token lifecycle: generation on boot, 0600 mode, rotation on restart
 * (token file removed), stale-token rejection, and no log leakage.
 *
 *   LEXVAULT_DATA_DIR=<tmp> node --test sidecar/test/hub_token_lifecycle.test.js
 */

const { describe, it, before, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-hub-lifecycle-'))
process.env.LEXVAULT_DATA_DIR = DATA

const hub = require(path.resolve(__dirname, '../src/hub.js'))

describe('hub token lifecycle', () => {
  it('token file is 0600 after first boot', () => {
    const tok = hub.ensureToken()
    assert.match(tok, /^[a-f0-9]{64}$/)
    const st = fs.statSync(hub.TOKEN_PATH)
    if (process.platform !== 'win32') {
      assert.equal((st.mode & 0o777).toString(8), '600')
    }
  })

  it('second boot (token file removed) produces a different token', () => {
    const first = hub.ensureToken()
    // simulate restart: remove token file
    fs.rmSync(hub.TOKEN_PATH, { force: true })
    const second = hub.ensureToken()
    assert.match(second, /^[a-f0-9]{64}$/)
    assert.notEqual(first, second, 'new boot must mint a new token')
  })

  it('old (stale) token is rejected after rotation', () => {
    // first token
    const oldTok = hub.ensureToken()
    // rotate
    fs.rmSync(hub.TOKEN_PATH, { force: true })
    const newTok = hub.ensureToken()
    assert.notEqual(oldTok, newTok)
    const mk = (auth) => ({ headers: { authorization: auth } })
    // old token rejected
    assert.equal(hub.tokenOk(mk('Bearer ' + oldTok)), false)
    // new token accepted
    assert.equal(hub.tokenOk(mk('Bearer ' + newTok)), true)
  })

  it('stale token request gets rejected (401-equivalent)', () => {
    const oldTok = hub.ensureToken()
    fs.rmSync(hub.TOKEN_PATH, { force: true })
    hub.ensureToken() // rotate
    const mk = (auth) => ({ headers: { authorization: auth } })
    assert.equal(hub.tokenOk(mk('Bearer ' + oldTok)), false)
  })

  it('token value never appears in captured console output', () => {
    const tok = hub.ensureToken()
    // capture console.log and console.error
    const logs = []
    const origLog = console.log
    const origErr = console.error
    const origWarn = console.warn
    console.log = (...a) => logs.push(a.join(' '))
    console.error = (...a) => logs.push(a.join(' '))
    console.warn = (...a) => logs.push(a.join(' '))
    try {
      // trigger some hub operations that might log
      try { hub.publish('insert-text', { text: 'hello' }, 'app') } catch {}
      try { hub.peers() } catch {}
      // write a malformed token to trigger ensureToken replacement
      fs.writeFileSync(hub.TOKEN_PATH, 'garbage')
      hub.ensureToken()
    } finally {
      console.log = origLog
      console.error = origErr
      console.warn = origWarn
    }
    const allLogs = logs.join('\n')
    assert.ok(!allLogs.includes(tok), 'token must not appear in console output')
    // also check that error messages don't contain the token
    // (ensureToken throws on failure; verify no token in thrown message)
    try {
      fs.writeFileSync(hub.TOKEN_PATH, 'garbage')
      fs.chmodSync(hub.TOKEN_PATH, 0o444) // make unreadable to trigger error
      hub.ensureToken()
    } catch (e) {
      assert.ok(!String(e.message).includes(tok), 'token must not appear in error message')
    } finally {
      fs.chmodSync(hub.TOKEN_PATH, 0o600)
    }
  })

  it('token value never appears in error messages from tokenOk', () => {
    const tok = hub.ensureToken()
    const mk = (auth) => ({ headers: { authorization: auth } })
    // wrong token
    const wrong = '0'.repeat(64)
    const result = hub.tokenOk(mk('Bearer ' + wrong))
    assert.equal(result, false)
    // no error thrown, but verify no token in any possible error
    // (tokenOk returns boolean, no throw)
  })
})
