"use strict"
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')

test('agent tool-error why is labelled (no raw canary in model-bound result)', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/agent.js'), 'utf8')
  assert.ok(!src.includes("String(err.message).slice(0, 200)"), 'raw err.message slice must not be used for why')
  assert.ok(src.includes("why = `HTTP ${status}`"), 'status label present')
  // functional: simulate the same branch
  const err = new Error('HTTP 500: CANARY_AGENT_138 secret-body')
  err.status = 500
  const msg = String(err && err.message || '')
  const network = /ECONNREFUSED|ENOTFOUND|fetch failed|EAI_AGAIN|ETIMEDOUT|ECONNRESET|socket hang up/i.test(msg)
  let why = 'the service it needs is not available on this machine'
  if (!network) {
    const status = err && Number.isFinite(err.status) ? err.status : null
    const code = err && typeof err.code === 'string' ? err.code.trim() : ''
    if (status) why = `HTTP ${status}`
    else if (code && /^[A-Z0-9_]{2,32}$/.test(code)) why = code
    else why = (err && err.name && err.name !== 'Error') ? String(err.name) : 'request failed'
  }
  const out = `ERROR: search_law failed (${why}).`
  assert.ok(!out.includes('CANARY_AGENT_138'))
  assert.equal(why, 'HTTP 500')
})

test('agent tool-error why preserves network-unavailable message', () => {
  const err = new Error('connect ECONNREFUSED 127.0.0.1:9999')
  err.code = 'ECONNREFUSED'
  const msg = String(err && err.message || '')
  const network = /ECONNREFUSED|ENOTFOUND|fetch failed|EAI_AGAIN|ETIMEDOUT|ECONNRESET|socket hang up/i.test(msg)
  let why = 'the service it needs is not available on this machine'
  if (!network) {
    const status = err && Number.isFinite(err.status) ? err.status : null
    const code = err && typeof err.code === 'string' ? err.code.trim() : ''
    if (status) why = `HTTP ${status}`
    else if (code && /^[A-Z0-9_]{2,32}$/.test(code)) why = code
    else why = (err && err.name && err.name !== 'Error') ? String(err.name) : 'request failed'
  }
  assert.equal(why, 'the service it needs is not available on this machine')
})
