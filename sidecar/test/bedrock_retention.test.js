"use strict"
/**
 * Bedrock retention setNone() must not leak provider body/key-like text in
 * returned error when upstream responds 401/403 (PR513 residual).
 *
 *   node --test test/bedrock_retention.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-bedrock-ret-'))
process.env.LEXVAULT_DATA_DIR = DATA

const SENTINEL = 'sk-secret-SENTINEL-999'
const KEY_IN_SCOPE = 'bedrock-api-key-SUPERSECRET-12345678'
let lastStatus = 403

const fake = http.createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', () => {
    res.writeHead(lastStatus, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({
      error: 'AccessDenied',
      detail: `token ${SENTINEL}`,
      echoed_key: KEY_IN_SCOPE,
    }))
  })
})

let base
test.before(async () => {
  await new Promise((r) => fake.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${fake.address().port}`
})
test.after(() => { fake.close(); fs.rmSync(DATA, { recursive: true, force: true }) })

const { setNone } = require('../src/providers/bedrock_retention')

test('setNone 403 returns no provider body/key-like text in error', async () => {
  lastStatus = 403
  const r = await setNone({ region: 'eu-central-1', controlUrl: base }, KEY_IN_SCOPE)
  assert.strictEqual(r.ok, false)
  assert.ok(r.manual && typeof r.manual.command === 'string', 'manual step preserved')
  const err = String(r.error || '')
  assert.ok(!err.includes(SENTINEL), 'sentinel from provider body must not leak')
  assert.ok(!err.includes(KEY_IN_SCOPE), 'key in scope must not leak')
  // Normal non-secret context preserved.
  assert.match(err, /HTTP 403/)
  assert.match(err, /AWS Bedrock data retention/)
})

test('setNone 401 returns no provider body/key-like text in error', async () => {
  lastStatus = 401
  const r = await setNone({ region: 'eu-central-1', controlUrl: base }, KEY_IN_SCOPE)
  assert.strictEqual(r.ok, false)
  assert.ok(r.manual && typeof r.manual.en === 'string', 'manual step preserved')
  const err = String(r.error || '')
  assert.ok(!err.includes(SENTINEL), 'sentinel from provider body must not leak')
  assert.ok(!err.includes(KEY_IN_SCOPE), 'key in scope must not leak')
  assert.match(err, /HTTP 401/)
})
