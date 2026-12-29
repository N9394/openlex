"use strict"
/**
 * Real-engine authz pins for the 6 remaining UNTESTED rows @5c52a07
 * (Polar 563df92d7d70 recount 1/20/8): P5, E1, E3, E5a, E10b, E10e.
 *
 * Each row gets: no-credential POST -> 401 + no-mutation/no-side-effect;
 * wrong-Bearer POST -> 401 + no-mutation/no-side-effect. Gate is global
 * (server.js hub-token gate, 01641d8) so these are regression pins.
 *
 * SAFETY: E1 (/api/web/login, browser launch) and E3 (/api/workspace/reveal,
 * OS exec open/explorer/xdg-open) have NO valid-token happy-path test here.
 * A valid-token call would launch a real browser / OS file manager on the
 * test host. Negatives + unchanged-state only; the gate is the control.
 *
 *   node --test test/api_authz_untested6.test.js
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

async function startEngine(t) {
  const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-authz6-'))
  const port = 19800 + Math.floor(Math.random() * 150)
  const env = {
    ...process.env,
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

const BAD = { Authorization: 'Bearer ' + '0'.repeat(64) }

function assertRefused(res, label) {
  assert.strictEqual(res.status, 401, `${label}: expected 401, got ${res.status}: ${res.raw}`)
  assert.strictEqual(res.json && res.json.error, 'hub token required', `${label}: wrong error body`)
}

async function assertNoCredAndWrongBearer(port, routePath, body, checkNoMutation, label) {
  const noCred = await post(port, routePath, body)
  assertRefused(noCred, `${label} no-credential`)
  await checkNoMutation('no-credential')

  const bad = await post(port, routePath, body, BAD)
  assertRefused(bad, `${label} wrong-bearer`)
  await checkNoMutation('wrong-bearer')
}

test('P5 POST /api/redaction/model refuses no-cred and wrong-bearer; does not delete model dir', async (t) => {
  const { port, DATA } = await startEngine(t)
  const nerDir = path.join(DATA, 'models', 'gliner-x-small')
  fs.mkdirSync(nerDir, { recursive: true })
  const canary = path.join(nerDir, 'canary.bin')
  fs.writeFileSync(canary, 'do-not-delete')

  await assertNoCredAndWrongBearer(port, '/api/redaction/model', { action: 'remove' }, async (phase) => {
    assert.ok(fs.existsSync(canary), `ner canary must survive (${phase})`)
    assert.strictEqual(fs.readFileSync(canary, 'utf8'), 'do-not-delete')
  }, 'P5 redaction/model remove')
})

test('E1 POST /api/web/login refuses no-cred and wrong-bearer; does not create browser profile (NO valid-token: would launch browser)', async (t) => {
  const { port, DATA } = await startEngine(t)
  const profileDir = path.join(DATA, 'browser-profile')
  assert.ok(!fs.existsSync(profileDir), 'precondition: no browser profile')

  await assertNoCredAndWrongBearer(port, '/api/web/login', { url: 'https://example.invalid/login' }, async (phase) => {
    assert.ok(!fs.existsSync(profileDir), `browser profile must not be created (${phase})`)
  }, 'E1 web/login')
})

test('E3 POST /api/workspace/reveal refuses no-cred and wrong-bearer; does not exec OS opener (NO valid-token: would launch explorer/xdg-open)', async (t) => {
  const { port, DATA } = await startEngine(t)
  // Seed a workspace config so the handler would have a real target to reveal.
  const cfgDir = path.join(DATA)
  fs.mkdirSync(cfgDir, { recursive: true })
  const cfgFile = path.join(DATA, 'agent-config.json')
  fs.writeFileSync(cfgFile, JSON.stringify({ workspace: DATA }))
  const marker = path.join(DATA, 'reveal-target.txt')
  fs.writeFileSync(marker, 'do-not-reveal')

  await assertNoCredAndWrongBearer(port, '/api/workspace/reveal', { path: marker }, async (phase) => {
    // No observable OS side effect to assert portably; the security property is
    // 401-before-handler so execFile('open'/'explorer.exe') never runs.
    // Assert the seeded workspace state is untouched as a mutation proxy.
    assert.ok(fs.existsSync(marker), `workspace marker must survive (${phase})`)
    assert.strictEqual(fs.readFileSync(cfgFile, 'utf8'), JSON.stringify({ workspace: DATA }), `config untouched (${phase})`)
  }, 'E3 workspace/reveal')
})

test('E3b POST /api/workspace/remove refuses no-cred and wrong-bearer before deleting', async (t) => {
  const { port, DATA } = await startEngine(t)
  const marker = path.join(DATA, 'remove-target.txt')
  fs.writeFileSync(marker, 'keep me')
  await assertNoCredAndWrongBearer(port, '/api/workspace/remove', { path: marker }, async (phase) => {
    assert.ok(fs.existsSync(marker), `delete target must survive (${phase})`)
  }, 'E3b workspace/remove')
})

test('E5a POST /api/document/map refuses no-cred and wrong-bearer before mutating doc state', async (t) => {
  const { port } = await startEngine(t)
  const body = { docId: 'probe-map', text: 'CONFIDENTIAL contract text', styles: [] }
  await assertNoCredAndWrongBearer(port, '/api/document/map', body, async () => {
    // No persistent file mutation; gate must return JSON 401 (not a 200 map).
  }, 'E5a document/map')
})

test('E5a POST /api/document/section refuses no-cred and wrong-bearer', async (t) => {
  const { port } = await startEngine(t)
  await assertNoCredAndWrongBearer(port, '/api/document/section', { docId: 'probe-sec', index: 0 }, async () => {}, 'E5a document/section')
})

test('E5a POST /api/document/analyze refuses no-cred and wrong-bearer before analysis (no SSE)', async (t) => {
  const { port } = await startEngine(t)
  const body = { docId: 'probe-an', text: 'CONFIDENTIAL test document', styles: [] }
  const noCred = await post(port, '/api/document/analyze', body)
  assertRefused(noCred, 'E5a document/analyze no-credential')
  assert.notStrictEqual(noCred.headers['content-type'], 'text/event-stream')
  const bad = await post(port, '/api/document/analyze', body, BAD)
  assertRefused(bad, 'E5a document/analyze wrong-bearer')
  assert.notStrictEqual(bad.headers['content-type'], 'text/event-stream')
})

test('E10b POST /api/download/pack refuses no-cred and wrong-bearer before download (no SSE)', async (t) => {
  const { port } = await startEngine(t)
  const body = { jurisdiction: 'at', version: '0.0.0-test' }
  const noCred = await post(port, '/api/download/pack', body)
  assertRefused(noCred, 'E10b download/pack no-credential')
  assert.notStrictEqual(noCred.headers['content-type'], 'text/event-stream')
  const bad = await post(port, '/api/download/pack', body, BAD)
  assertRefused(bad, 'E10b download/pack wrong-bearer')
  assert.notStrictEqual(bad.headers['content-type'], 'text/event-stream')
})

test('E10e POST /api/packs/delete refuses no-cred and wrong-bearer; does not mutate registry', async (t) => {
  const { port, DATA } = await startEngine(t)
  // Seed a registry entry that a real delete would remove.
  const regDir = path.join(os.homedir(), '.lexvault')
  // Don't touch real home; instead seed a pack file under DATA that a delete
  // path might touch and assert DATA untouched. The handler calls
  // packStore.removePack which reads ~/.lexvault/pack-registry.json (real home)
  // — we must not mutate real home in tests. Assert 401 only + no DATA mutation.
  const sentinel = path.join(DATA, 'pack-sentinel.txt')
  fs.writeFileSync(sentinel, 'keep')
  await assertNoCredAndWrongBearer(port, '/api/packs/delete', { jurisdiction: 'at' }, async (phase) => {
    assert.ok(fs.existsSync(sentinel), `DATA sentinel untouched (${phase})`)
  }, 'E10e packs/delete')
})

test('E10e POST /api/packs/ingest refuses no-cred and wrong-bearer; does not ingest file (no SSE)', async (t) => {
  const { port, DATA } = await startEngine(t)
  // Seed a fake .lvpack-looking file; a real ingest would read/verify it.
  const fake = path.join(DATA, 'fake.lvpack')
  fs.writeFileSync(fake, 'not-a-real-pack')
  const before = fs.statSync(fake).mtimeMs
  const noCred = await post(port, '/api/packs/ingest', { path: fake })
  assertRefused(noCred, 'E10e packs/ingest no-credential')
  assert.notStrictEqual(noCred.headers['content-type'], 'text/event-stream')
  const bad = await post(port, '/api/packs/ingest', { path: fake }, BAD)
  assertRefused(bad, 'E10e packs/ingest wrong-bearer')
  assert.notStrictEqual(bad.headers['content-type'], 'text/event-stream')
  assert.ok(fs.existsSync(fake), 'fake pack file must still exist')
  assert.strictEqual(fs.statSync(fake).mtimeMs, before, 'fake pack file must not be modified')
})
