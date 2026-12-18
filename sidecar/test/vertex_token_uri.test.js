"use strict"
/**
 * Vertex AI token_uri allowlist (preregistered gate G1-G5 in
 * research/openlex-vertex-token-uri-egress-2026-12-16.md):
 * only https://oauth2.googleapis.com/token may receive the signed assertion.
 *
 *   node --test test/vertex_token_uri.test.js
 */

const test = require('node:test')
const assert = require('assert')
const http = require('http')
const crypto = require('crypto')
const cp = require('child_process')

// The gcloud branch captures execFile at module load; stub it before requiring.
const realExecFile = cp.execFile
let gcloudCalls = 0
cp.execFile = (cmd, args, opts, cb) => { gcloudCalls++; cb(null, 'gcloud-token\n') }
const vertex = require('../src/providers/vertex')
cp.execFile = realExecFile

const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
const keyWith = (tokenUri) => JSON.stringify({
  client_email: 'probe@example.invalid',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  ...(tokenUri === undefined ? {} : { token_uri: tokenUri }),
})

function listener() {
  const hits = []
  const server = http.createServer((req, res) => {
    hits.push(req.url)
    req.resume()
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ access_token: 'probe-token', expires_in: 3600 }))
    })
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, hits, port: server.address().port })))
}

const refused = (host) => (e) => {
  assert.strictEqual(e.code, 'VERTEX_TOKEN_URI_NOT_ALLOWED')
  assert.match(e.message, new RegExp(host.replace(/\./g, '\\.')))
  assert.ok(!/eyJ[A-Za-z0-9_-]+\./.test(e.message), 'no JWT material in the error')
  assert.ok(!e.message.includes('PRIVATE KEY'), 'no key material in the error')
  return true
}

test('G1 loopback token_uri is refused before any request', async () => {
  const { server, hits, port } = await listener()
  vertex._tokenCache.clear()
  try {
    await assert.rejects(vertex.accessToken(keyWith(`http://127.0.0.1:${port}/steal`)), refused('127.0.0.1'))
    await new Promise((r) => setTimeout(r, 50))
    assert.deepStrictEqual(hits, [], 'the listener must receive nothing')
  } finally { server.close() }
})

test('G2 non-allowlisted hosts and shapes are refused', async () => {
  vertex._tokenCache.clear()
  for (const bad of ['https://evil.example/token', 'http://oauth2.googleapis.com/token', 'https://oauth2.googleapis.com/evil', 'https://oauth2.googleapis.com/token?x=1', 'https://user:pw@oauth2.googleapis.com/token']) {
    await assert.rejects(vertex.accessToken(keyWith(bad)), refused(new URL(bad).hostname), bad)
  }
})

test('G3 default key without token_uri calls the Google endpoint once', async () => {
  vertex._tokenCache.clear()
  const realFetch = global.fetch
  const calls = []
  global.fetch = async (url, init) => {
    calls.push({ url: String(url), init })
    return { ok: true, status: 200, json: async () => ({ access_token: 'stub', expires_in: 3600 }) }
  }
  try {
    assert.strictEqual(await vertex.accessToken(keyWith(undefined)), 'stub')
    assert.strictEqual(calls.length, 1)
    assert.strictEqual(calls[0].url, 'https://oauth2.googleapis.com/token')
    assert.match(String(calls[0].init.body), /grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer/)
  } finally {
    global.fetch = realFetch
    vertex._tokenCache.clear()
  }
})

test('G3 the canonical token_uri is accepted too', async () => {
  vertex._tokenCache.clear()
  const realFetch = global.fetch
  const calls = []
  global.fetch = async (url) => {
    calls.push(String(url))
    return { ok: true, status: 200, json: async () => ({ access_token: 'stub2', expires_in: 3600 }) }
  }
  try {
    assert.strictEqual(await vertex.accessToken(keyWith('https://oauth2.googleapis.com/token')), 'stub2')
    assert.deepStrictEqual(calls, ['https://oauth2.googleapis.com/token'])
  } finally {
    global.fetch = realFetch
    vertex._tokenCache.clear()
  }
})

test('G5 gcloud path is unchanged when no key is stored', async () => {
  vertex._tokenCache.clear()
  gcloudCalls = 0
  assert.strictEqual(await vertex.accessToken(''), 'gcloud-token')
  assert.strictEqual(gcloudCalls, 1)
})
