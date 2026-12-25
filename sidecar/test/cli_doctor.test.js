"use strict"
/**
 * `openlex doctor` (bin/doctor.js): the checks are pure enough to test with
 * injected facts, and the output must never leak a key or proxy password.
 *
 *   node --test test/cli_doctor.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const net = require('net')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')
const doctor = require('../bin/doctor')

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
    s.on('error', reject)
  })
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-doctor-'))
}

const quiet = async () => ({ state: 'none' })
const noKeys = async () => ({ active: 'local', activeHasKey: null, envKeys: [] })
async function baseOpts(extra = {}) {
  return {
    dataDir: tempDir(),
    env: {},
    port: await freePort(),
    probeEngine: quiet,
    keyPresence: noKeys,
    qdrantOnPath: true,
    ...extra,
  }
}

test('a clean temp data dir has no failing check', async () => {
  const o = await baseOpts()
  try {
    const r = await doctor.diagnose(o)
    assert.strictEqual(r.ok, true, JSON.stringify(r.checks.filter((c) => c.status === 'fail')))
    const ids = r.checks.map((c) => c.id)
    for (const id of ['node', 'platform', 'data dir', 'disk', 'config', 'engine', 'qdrant', 'provider', 'proxy', 'tls']) assert.ok(ids.includes(id), id)
    assert.strictEqual(r.checks.find((c) => c.id === 'config').status, 'ok')
  } finally { fs.rmSync(o.dataDir, { recursive: true, force: true }) }
})

test('a port used by another program fails the engine check with an action', async () => {
  const srv = net.createServer()
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const o = await baseOpts({ port: srv.address().port })
  try {
    const r = await doctor.diagnose(o)
    const eng = r.checks.find((c) => c.id === 'engine')
    assert.strictEqual(eng.status, 'fail')
    assert.match(eng.action, /LEXVAULT_SIDECAR_PORT/)
    assert.strictEqual(r.ok, false)
  } finally { srv.close(); fs.rmSync(o.dataDir, { recursive: true, force: true }) }
})

test('an unwritable data dir fails with the override hint', { skip: process.platform === 'win32' && 'POSIX modes' }, async () => {
  const dir = tempDir()
  fs.chmodSync(dir, 0o500)
  const o = await baseOpts({ dataDir: dir })
  try {
    const r = await doctor.diagnose(o)
    const d = r.checks.find((c) => c.id === 'data dir')
    assert.strictEqual(d.status, 'fail')
    assert.match(d.action, /OPENLEX_DATA_DIR/)
  } finally { fs.chmodSync(dir, 0o700); fs.rmSync(dir, { recursive: true, force: true }) }
})

test('a corrupt settings JSON fails the config check by file name', async () => {
  const o = await baseOpts()
  fs.writeFileSync(path.join(o.dataDir, 'providers.json'), '{ not json')
  try {
    const r = await doctor.diagnose(o)
    const c = r.checks.find((x) => x.id === 'config')
    assert.strictEqual(c.status, 'fail')
    assert.match(c.detail, /providers\.json/)
  } finally { fs.rmSync(o.dataDir, { recursive: true, force: true }) }
})

test('keys and proxy passwords never reach the report', async () => {
  const o = await baseOpts({
    env: { HTTPS_PROXY: 'http://user:supersecret@proxy.local:8080', OPENLEX_KEY_OPENAI: 'sk-secret-value' },
    keyPresence: async () => ({ active: 'openai', activeHasKey: true, envKeys: ['openai'] }),
  })
  try {
    const r = await doctor.diagnose(o)
    const all = JSON.stringify(r) + doctor.render(r)
    assert.ok(!all.includes('supersecret'), 'proxy password leaked')
    assert.ok(!all.includes('sk-secret-value'), 'provider key leaked')
    assert.match(all, /http:\/\/\*\*\*@proxy\.local:8080/)
    assert.match(all, /openai: key set/)
  } finally { fs.rmSync(o.dataDir, { recursive: true, force: true }) }
})

test('redact strips userinfo from every URL scheme', () => {
  assert.strictEqual(doctor.redact('https://a:b@h/p'), 'https://***@h/p')
  assert.strictEqual(doctor.redact('socks5://tok@h:1, http://plain:2'), 'socks5://***@h:1, http://plain:2')
})

test('render lists every check and the verdict line', () => {
  const text = doctor.render({ ok: false, checks: [doctor._check('node', 'fail', 'v18.0.0 is too old', 'install Node 20'), doctor._check('disk', 'ok', '9000 MB free')] })
  assert.match(text, /openlex doctor/)
  assert.match(text, /fail node\s+v18\.0\.0 is too old/)
  assert.match(text, /-> install Node 20/)
  assert.match(text, /some checks failed/)
})

test('the CLI runs doctor without the engine and prints JSON', async () => {
  const dir = tempDir()
  const port = await freePort()
  try {
    const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'openlex.js'), 'doctor', '--json'], {
      env: { ...process.env, LEXVAULT_DATA_DIR: dir, OPENLEX_DATA_DIR: dir, LEXVAULT_SIDECAR_PORT: String(port) },
      encoding: 'utf8',
      timeout: 60000,
    })
    assert.strictEqual(r.status, 0, `${r.stdout}\n${r.stderr}`)
    const json = JSON.parse(r.stdout)
    assert.ok(Array.isArray(json.checks) && json.checks.some((c) => c.id === 'node' && c.status === 'ok'))
    assert.strictEqual(typeof json.ok, 'boolean')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
