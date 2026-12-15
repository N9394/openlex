"use strict"
/**
 * Sensitive secret-write routes must refuse a no-credential local request
 * before mutating state. These three routes previously ran their handler
 * for any loopback request with only Host+Content-Type (no Origin, no hub
 * token) — the same local-program shape request_guard answers with 200 on
 * /api/sessions.
 *
 * Pinned gap (state/results/9c0c3002f738.md, S1/S3/S4 @ 68327c3): real-engine
 * POST returned 200 and wrote the secret. Expected after the gate: 401 JSON
 * (mirrors server.js hub gate) and no mutation.
 *
 *   node --test test/api_authz.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')
const { spawn } = require('child_process')

function post(port, p, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body)
    const r = http.request({
      host: '127.0.0.1', port, path: p, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), ...headers },
    }, (res) => {
      let raw = ''
      res.on('data', (c) => { raw += c })
      res.on('end', () => {
        let json = null
        try { json = JSON.parse(raw) } catch {}
        resolve({ status: res.statusCode, raw, json, headers: res.headers })
      })
    })
    r.on('error', reject)
    r.end(data)
  })
}

function get(port, p, headers = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path: p, method: 'GET', headers }, (res) => {
      let raw = ''
      res.on('data', (c) => { raw += c })
      res.on('end', () => { let json = null; try { json = JSON.parse(raw) } catch {}; resolve({ status: res.statusCode, raw, json }) })
    })
    r.on('error', reject)
    r.end()
  })
}

async function startEngine(t, { binDir, secretLog, secretStore }) {
  const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-authz-'))
  const port = 19800 + Math.floor(Math.random() * 150)
  const env = {
    ...process.env,
    PATH: `${binDir}${path.delimiter}${process.env.PATH || ''}`,
    LEXVAULT_DATA_DIR: DATA,
    OPENLEX_DATA_DIR: DATA,
    LEXVAULT_SIDECAR_PORT: String(port),
    LEXVAULT_LLM_URL: 'http://127.0.0.1:1',
    LEXVAULT_QDRANT_URL: 'http://127.0.0.1:1',
    LEXVAULT_SIDECAR_CERT: '/nonexistent',
    LEXVAULT_SIDECAR_KEY: '/nonexistent',
    OPENLEX_MONITORS: '0',
    LEXVAULT_KEEPALIVE: '1',
    OPENLEX_TRUSTED_ORIGINS: '',
    FAKE_SECRET_LOG: secretLog,
    FAKE_SECRET_STORE: secretStore,
  }
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], { env, stdio: 'ignore' })
  t.after(async () => {
    child.kill()
    await new Promise((r) => setTimeout(r, 200))
    fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  })
  let up = false
  for (let i = 0; i < 150 && !up; i++) {
    try { up = (await get(port, '/health')).status === 200 } catch { /* starting */ }
    if (!up) await new Promise((r) => setTimeout(r, 100))
  }
  assert.ok(up, 'engine started')
  return { port, DATA }
}

function makeFakeSecretTool(dir) {
  fs.mkdirSync(dir, { recursive: true })
  const tool = path.join(dir, 'secret-tool')
  fs.writeFileSync(tool, [
    '#!/usr/bin/env bash',
    'echo "$@" >> "${FAKE_SECRET_LOG:?missing}"',
    'if [ "$1" = "store" ]; then cat > "${FAKE_SECRET_STORE:?missing}"; exit 0; fi',
    'if [ "$1" = "lookup" ]; then if [ -f "${FAKE_SECRET_STORE}" ]; then cat "${FAKE_SECRET_STORE}"; exit 0; fi; exit 1; fi',
    'if [ "$1" = "clear" ]; then rm -f "${FAKE_SECRET_STORE}"; exit 0; fi',
    'exit 1',
    '',
  ].join('\n'))
  fs.chmodSync(tool, 0o755)
}

function secretWrites(secretLog) {
  if (!fs.existsSync(secretLog)) return []
  return fs.readFileSync(secretLog, 'utf8').trim().split('\n').filter(Boolean)
}

test('S3 POST /api/providers/key refuses no-credential local request and does not mutate secret', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-authz-s3-'))
  const binDir = path.join(tmp, 'bin')
  const secretLog = path.join(tmp, 'secret.log')
  const secretStore = path.join(tmp, 'secret.store')
  makeFakeSecretTool(binDir)
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const { port } = await startEngine(t, { binDir, secretLog, secretStore })

  const res = await post(port, '/api/providers/key', { provider: 'openai', key: 'sk-fake-test' })
  assert.strictEqual(res.status, 401, `expected 401, got ${res.status}: ${res.raw}`)
  assert.deepStrictEqual(secretWrites(secretLog), [], 'secret-tool must not be called before auth')
  assert.ok(!fs.existsSync(secretStore), 'no secret must be stored')
})

test('S4 POST /api/decide/key refuses no-credential local request and does not mutate secret', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-authz-s4-'))
  const binDir = path.join(tmp, 'bin')
  const secretLog = path.join(tmp, 'secret.log')
  const secretStore = path.join(tmp, 'secret.store')
  makeFakeSecretTool(binDir)
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const { port } = await startEngine(t, { binDir, secretLog, secretStore })

  const res = await post(port, '/api/decide/key', { key: 'sk-fake-test' })
  assert.strictEqual(res.status, 401, `expected 401, got ${res.status}: ${res.raw}`)
  assert.deepStrictEqual(secretWrites(secretLog), [], 'secret-tool must not be called before auth')
  assert.ok(!fs.existsSync(secretStore), 'no secret must be stored')
})

test('S1 POST /api/sources/key (generic branch) refuses no-credential local request and does not mutate secret', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-authz-s1-'))
  const binDir = path.join(tmp, 'bin')
  const secretLog = path.join(tmp, 'secret.log')
  const secretStore = path.join(tmp, 'secret.store')
  makeFakeSecretTool(binDir)
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const { port } = await startEngine(t, { binDir, secretLog, secretStore })

  // "oldp" is a built-in preset source name (non-law connector), so the
  // handler takes the generic secrets.setKey('source-<name>') branch.
  const res = await post(port, '/api/sources/key', { name: 'oldp', key: 'sk-fake-test' })
  assert.strictEqual(res.status, 401, `expected 401, got ${res.status}: ${res.raw}`)
  assert.deepStrictEqual(secretWrites(secretLog), [], 'secret-tool must not be called before auth')
  assert.ok(!fs.existsSync(secretStore), 'no secret must be stored')
})

test('P5 POST /api/redaction/model remove refuses no-credential local request and does not delete model dir', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-authz-p5-'))
  const binDir = path.join(tmp, 'bin')
  const secretLog = path.join(tmp, 'secret.log')
  const secretStore = path.join(tmp, 'secret.store')
  makeFakeSecretTool(binDir)
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const { port, DATA } = await startEngine(t, { binDir, secretLog, secretStore })

  // Seed a canary inside the NER model dir the handler would rm -rf.
  const nerDir = path.join(DATA, 'models', 'gliner-x-small')
  fs.mkdirSync(nerDir, { recursive: true })
  const canary = path.join(nerDir, 'canary.bin')
  fs.writeFileSync(canary, 'do-not-delete')

  const res = await post(port, '/api/redaction/model', { action: 'remove' })
  assert.strictEqual(res.status, 401, `expected 401, got ${res.status}: ${res.raw}`)
  assert.strictEqual(res.json && res.json.error, 'hub token required')
  assert.ok(fs.existsSync(canary), 'ner model dir must not be deleted before auth')
  assert.deepStrictEqual(secretWrites(secretLog), [], 'no secret side effects before auth')
})

test('E1 POST /api/web/login refuses no-credential local request and does not create browser profile', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-authz-e1-'))
  const binDir = path.join(tmp, 'bin')
  const secretLog = path.join(tmp, 'secret.log')
  const secretStore = path.join(tmp, 'secret.store')
  makeFakeSecretTool(binDir)
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const { port, DATA } = await startEngine(t, { binDir, secretLog, secretStore })

  const profileDir = path.join(DATA, 'browser-profile')
  assert.ok(!fs.existsSync(profileDir), 'precondition: no browser profile')

  const res = await post(port, '/api/web/login', { url: 'https://example.invalid/login' })
  assert.strictEqual(res.status, 401, `expected 401, got ${res.status}: ${res.raw}`)
  assert.strictEqual(res.json && res.json.error, 'hub token required')
  assert.ok(!fs.existsSync(profileDir), 'browser profile/session must not be created before auth')
  assert.deepStrictEqual(secretWrites(secretLog), [], 'no secret side effects before auth')
})

test('E5a POST /api/document/analyze refuses no-credential local request before analysis work', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-authz-e10b-'))
  const binDir = path.join(tmp, 'bin')
  const secretLog = path.join(tmp, 'secret.log')
  const secretStore = path.join(tmp, 'secret.store')
  makeFakeSecretTool(binDir)
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const { port } = await startEngine(t, { binDir, secretLog, secretStore })

  const res = await post(port, '/api/document/analyze', { docId: 'probe', text: 'CONFIDENTIAL test document', styles: [] })
  assert.strictEqual(res.status, 401, `expected 401, got ${res.status}: ${res.raw}`)
  assert.strictEqual(res.json && res.json.error, 'hub token required')
  assert.notStrictEqual(res.headers['content-type'], 'text/event-stream')
  assert.deepStrictEqual(secretWrites(secretLog), [], 'no secret side effects before auth')
})
