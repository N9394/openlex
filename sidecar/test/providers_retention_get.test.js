"use strict"
/**
 * GET /api/providers/retention is a read: it answers from the remembered
 * Bedrock retention state with no outbound request and no disk write.
 *
 * The bug (state/results/743ec8cf3387.md): the GET branch called
 * retention.check(), which fetches https://bedrock.<region>.amazonaws.com/
 * data-retention and rewrites data/bedrock-retention.json. A GET must not do
 * either; only POST (switch zero retention on) may run the live check.
 *
 * Method: the real engine on a throwaway data dir, with a preload spy that
 * records global fetch() calls and fs mutations only while an "armed" file
 * exists (so startup writes are not attributed to the GET), plus a capture
 * HTTP server as the Bedrock control URL (any outbound call would land there)
 * and a snapshot of the remembered state file (content + mtime).
 *
 *   node --test test/providers_retention_get.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const http = require('http')
const net = require('net')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-retention-get-'))
const SPY = path.join(DATA, 'spy.js')
const SPY_LOG = path.join(DATA, 'spy.log')
const SPY_ARM = path.join(DATA, 'armed')
const STATE = path.join(DATA, 'bedrock-retention.json')
const SEEDED = { mode: 'none', confirmed: true, checkedAt: '2026-12-17T00:00:00.000Z' }
let child = null
let base = ''
let ctl = null
let ctlHits = 0

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
    s.on('error', reject)
  })
}

test.before(async () => {
  ctl = http.createServer((req, res) => {
    ctlHits++
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ mode: 'inherit', updated_at: '2026-12-17T01:00:00Z' }))
  })
  await new Promise((r) => ctl.listen(0, '127.0.0.1', r))
  fs.writeFileSync(path.join(DATA, 'providers.json'), JSON.stringify({
    overrides: { bedrock: { controlUrl: `http://127.0.0.1:${ctl.address().port}`, region: 'eu-central-1' } },
  }))
  fs.writeFileSync(STATE, `${JSON.stringify({ 'eu-central-1': SEEDED }, null, 2)}\n`)
  fs.writeFileSync(SPY, `"use strict"
// Records fetch() and fs mutations only while the arm file exists.
const fs = require('fs')
const log = process.env.SPY_LOG
const arm = process.env.SPY_ARM
const fd = fs.openSync(log, 'a')
const record = (kind, detail) => { try { fs.writeSync(fd, JSON.stringify({ kind, detail }) + '\\n') } catch {} }
const armed = () => { try { return fs.existsSync(arm) } catch { return false } }
for (const name of ['writeFileSync', 'appendFileSync', 'mkdirSync', 'renameSync', 'unlinkSync']) {
  const orig = fs[name].bind(fs)
  fs[name] = (...args) => { if (armed() && String(args[0]) !== log) record('fs.' + name, String(args[0])); return orig(...args) }
}
const origFetch = global.fetch
global.fetch = (...args) => { if (armed()) record('fetch', String(args[0])); return origFetch(...args) }
`)
  const port = await freePort()
  base = `http://127.0.0.1:${port}`
  const env = {
    ...process.env,
    LEXVAULT_DATA_DIR: DATA,
    LEXVAULT_SIDECAR_PORT: String(port),
    LEXVAULT_LLM_URL: 'http://127.0.0.1:1',
    LEXVAULT_QDRANT_URL: 'http://127.0.0.1:1',
    OPENLEX_MONITORS: '0',
    OPENLEX_KEY_BEDROCK: 'bedrock-api-key-test',
    SPY_LOG,
    SPY_ARM,
  }
  child = spawn(process.execPath, ['--require', SPY, path.join(__dirname, '..', 'src', 'server.js')], {
    env, stdio: ['ignore', 'ignore', 'pipe'],
  })
  const deadline = Date.now() + 30000
  for (;;) {
    try { if ((await fetch(`${base}/health`)).ok) break } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error('engine did not come up')
    await new Promise((r) => setTimeout(r, 200))
  }
})

test.after(() => {
  if (child) child.kill('SIGTERM')
  if (ctl) ctl.close()
  fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
})

test('GET /api/providers/retention makes no outbound call and writes nothing', async () => {
  const before = { text: fs.readFileSync(STATE, 'utf8'), mtime: fs.statSync(STATE).mtimeMs, hits: ctlHits }
  fs.writeFileSync(SPY_LOG, '')
  fs.writeFileSync(SPY_ARM, '')
  let r
  let json
  try {
    r = await fetch(`${base}/api/providers/retention?provider=bedrock`)
    json = await r.json()
  } finally {
    fs.rmSync(SPY_ARM, { force: true })
  }
  const events = fs.existsSync(SPY_LOG)
    ? fs.readFileSync(SPY_LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : []
  const fetches = events.filter((e) => e.kind === 'fetch')
  const writes = events.filter((e) => e.kind.startsWith('fs.'))
  const stateText = fs.readFileSync(STATE, 'utf8')
  const stateMtime = fs.statSync(STATE).mtimeMs

  assert.strictEqual(r.status, 200)
  const problems = []
  if (writes.length) problems.push(`disk writes: ${JSON.stringify(writes)}`)
  if (fetches.length) problems.push(`outbound calls: ${JSON.stringify(fetches)}`)
  if (ctlHits !== before.hits) problems.push(`Bedrock control endpoint hits: ${ctlHits - before.hits}`)
  if (stateText !== before.text) problems.push('the remembered state file changed')
  if (stateMtime !== before.mtime) problems.push('the remembered state file was rewritten')
  assert.deepStrictEqual(problems, [], problems.join('\n'))
  assert.strictEqual(json.ok, true, JSON.stringify(json))
  assert.strictEqual(json.mode, SEEDED.mode, 'GET answers from the remembered state')
  assert.strictEqual(json.confirmed, SEEDED.confirmed)
  assert.strictEqual(json.checkedAt, SEEDED.checkedAt)
})
