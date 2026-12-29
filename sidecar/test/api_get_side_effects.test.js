"use strict"
/**
 * Unauthenticated GETs must not spawn the keychain helper or hit the registry.
 *
 * Pinned gap (OPENLEX-GET-SIDE-EFFECT-AUDIT-V1, research/openlex-get-side-effects-2026-12-19.md
 * @ 2294965): GET /api/providers calls secrets.hasKey per key-needing provider (spawns the
 * OS credential helper), GET /api/status calls it through llmPing for the active cloud
 * provider, and GET /api/setup/status must not fetch/write the tier registry.
 * secrets.hasKeyLocal exists for exactly these unauthenticated reads.
 *
 * Contract note (rebase onto main 1722489 / #416): /api/setup/status is cache-only
 * and ungated on GET (main contract); the refresh POST is gated separately. The
 * security property preserved here is: no keychain spawn, no registry fetch/write
 * from GET /api/setup/status regardless of caller.
 *
 * The engine runs for real with a fake `secret-tool` on PATH that logs every call, and a
 * fake licence server that logs every registry request. No keychain, no network.
 *
 *   node --test test/api_get_side_effects.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')
const { spawn } = require('child_process')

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

/** Fake licence server: logs every path; answers the tier registry with a fixed one. */
function startLicenseServer(t) {
  const paths = []
  const srv = http.createServer((req, res) => {
    paths.push(req.url)
    if (req.url.startsWith('/api/app/tiers')) { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ models: { 'fake-model': { filename: 'fake.gguf' } } })) }
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}')
  })
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => {
    t.after(() => srv.close())
    resolve({ port: srv.address().port, paths })
  }))
}

async function startEngine(t, { binDir, secretLog, licenseUrl, providers }) {
  const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-getfx-'))
  const port = 19950 + Math.floor(Math.random() * 150)
  if (providers) fs.writeFileSync(path.join(DATA, 'providers.json'), JSON.stringify(providers))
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
    LEXVAULT_LICENSE_URL: licenseUrl,
    FAKE_SECRET_LOG: secretLog,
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
    'exit 1',
    '',
  ].join('\n'))
  fs.chmodSync(tool, 0o755)
}

function secretCalls(secretLog) {
  if (!fs.existsSync(secretLog)) return []
  return fs.readFileSync(secretLog, 'utf8').trim().split('\n').filter(Boolean)
}

/** One scratch bin dir + secret log per test. */
function scratch(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-getfx-bin-'))
  const binDir = path.join(tmp, 'bin')
  const secretLog = path.join(tmp, 'secret.log')
  makeFakeSecretTool(binDir)
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  return { binDir, secretLog }
}

test('GET /api/providers does not spawn the keychain helper', async (t) => {
  const { binDir, secretLog } = scratch(t)
  const lic = await startLicenseServer(t)
  const { port } = await startEngine(t, { binDir, secretLog, licenseUrl: `http://127.0.0.1:${lic.port}/api/app/license` })
  // /api/providers is hub/pane-gated on main (#389); an unauthenticated local
  // caller gets 401 before the handler and no credential helper is spawned.
  const res = await get(port, '/api/providers')
  assert.strictEqual(res.status, 401, res.raw)
  assert.deepStrictEqual(secretCalls(secretLog), [], 'an unauthenticated GET must not spawn the credential helper')
})

test('GET /api/status does not spawn the keychain helper for the active cloud provider', async (t) => {
  const { binDir, secretLog } = scratch(t)
  const lic = await startLicenseServer(t)
  const { port } = await startEngine(t, { binDir, secretLog, licenseUrl: `http://127.0.0.1:${lic.port}/api/app/license`, providers: { active: 'openai', overrides: {} } })
  const res = await get(port, '/api/status')
  assert.strictEqual(res.status, 200, res.raw)
  assert.deepStrictEqual(secretCalls(secretLog), [], 'an unauthenticated GET must not spawn the credential helper')
})

test('GET /api/setup/status serves cached registry only (no fetch/write, no keychain)', async (t) => {
  const { binDir, secretLog } = scratch(t)
  const lic = await startLicenseServer(t)
  const { port, DATA } = await startEngine(t, { binDir, secretLog, licenseUrl: `http://127.0.0.1:${lic.port}/api/app/license` })
  // Main (#416) keeps GET /api/setup/status cache-only and ungated; the security
  // property is no registry fetch/write and no keychain spawn from the GET.
  const bare = await get(port, '/api/setup/status')
  assert.strictEqual(bare.status, 200, bare.raw)
  assert.deepStrictEqual(secretCalls(secretLog), [], 'GET /api/setup/status must not spawn the credential helper')
  assert.deepStrictEqual(lic.paths.filter((p) => p.startsWith('/api/app/tiers')), [], 'an unauthenticated GET must not fetch the registry')
  assert.deepStrictEqual(bare.json.available, [], 'no cached registry: nothing available, never fetched')
  // A pane-style GET also must not fetch the registry.
  const pane = { Origin: `http://127.0.0.1:${port}`, 'Sec-Fetch-Site': 'same-origin' }
  const res = await get(port, '/api/setup/status', pane)
  assert.strictEqual(res.status, 200, res.raw)
  assert.deepStrictEqual(lic.paths.filter((p) => p.startsWith('/api/app/tiers')), [], 'a pane GET must not fetch the registry either')
  // The cache is still served when it exists (no behaviour change beyond the fetch).
  fs.writeFileSync(path.join(DATA, 'tiers.json'), JSON.stringify({ models: { 'fake-model': {} } }))
  const again = await get(port, '/api/setup/status', pane)
  assert.deepStrictEqual(again.json.available, ['fake-model'])
})
