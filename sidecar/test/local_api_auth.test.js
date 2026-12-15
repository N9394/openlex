"use strict"
/**
 * Local API boundary: every POST needs the hub token unless it comes from
 * a pane in the browser (same-origin Origin + Sec-Fetch-Site). Reads (GET)
 * stay open to local programs. Boots a real engine on a throwaway data dir.
 *
 *   node --test test/local_api_auth.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const net = require('net')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-localapi-'))
let child = null
let base = ''
let token = ''

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
    s.on('error', reject)
  })
}

async function post(p, body, headers = {}) {
  const res = await fetch(`${base}${p}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
  return { status: res.status, json: await res.json().catch(() => null) }
}

async function get(p) {
  const res = await fetch(`${base}${p}`)
  return { status: res.status, json: await res.json().catch(() => null) }
}

test.before(async () => {
  const port = await freePort()
  base = `http://127.0.0.1:${port}`
  child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], {
    env: {
      ...process.env,
      LEXVAULT_DATA_DIR: DATA,
      LEXVAULT_SIDECAR_PORT: String(port),
      OPENLEX_MONITORS: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const deadline = Date.now() + 30000
  for (;;) {
    try { if ((await fetch(`${base}/health`)).ok) break } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error('engine did not come up')
    await new Promise((r) => setTimeout(r, 200))
  }
  token = fs.readFileSync(path.join(DATA, 'run', 'hub.token'), 'utf8').trim()
  assert.match(token, /^[a-f0-9]{64}$/)
})

test.after(() => {
  if (child) child.kill('SIGTERM')
  fs.rmSync(DATA, { recursive: true, force: true })
})

test('a POST without the hub token is refused', async () => {
  const r = await post('/api/policy', { rule: { mode: 'local-only' } })
  assert.strictEqual(r.status, 401, JSON.stringify(r.json))
})

test('a POST with a wrong token is refused', async () => {
  const r = await post('/api/policy', { rule: { mode: 'local-only' } }, { Authorization: `Bearer ${'0'.repeat(64)}` })
  assert.strictEqual(r.status, 401)
})

test('a POST with the hub token passes the gate', async () => {
  const r = await post('/api/policy', { rule: { mode: 'local-only' } }, { Authorization: `Bearer ${token}` })
  assert.strictEqual(r.status, 200, JSON.stringify(r.json))
})

test('a pane request (same-origin browser headers) needs no token', async () => {
  const r = await post('/api/policy', { rule: { mode: 'local-only' } }, {
    Origin: base,
    'Sec-Fetch-Site': 'same-origin',
  })
  assert.strictEqual(r.status, 200, JSON.stringify(r.json))
})

test('answering a permission prompt needs the token', async () => {
  const denied = await post('/api/permissions/answer', { id: 'no-such-request', decision: 'allow' })
  assert.strictEqual(denied.status, 401)
  const ok = await post('/api/permissions/answer', { id: 'no-such-request', decision: 'allow' }, { Authorization: `Bearer ${token}` })
  assert.strictEqual(ok.status, 404, 'past the gate, unknown request id')
})

test('editing permission rules needs the token', async () => {
  // GET /api/permissions (describe) is the unauthenticated read-back oracle:
  // the valid add must show there, and refused deny/remove attempts must
  // leave it byte-for-byte the same user layer.
  const auth = { Authorization: `Bearer ${token}` }
  const wrong = { Authorization: `Bearer ${'0'.repeat(64)}` }
  const added = await post('/api/permissions/rules', { action: 'allow', pattern: 'write_file' }, auth)
  assert.strictEqual(added.status, 200, JSON.stringify(added.json))
  assert.deepStrictEqual(added.json.user.allow, ['write_file'])
  const before = await get('/api/permissions')
  assert.strictEqual(before.status, 200, JSON.stringify(before.json))
  assert.deepStrictEqual(before.json.user, added.json.user)
  for (const headers of [{}, wrong]) {
    const denied = await post('/api/permissions/rules', { action: 'deny', pattern: 'write_file' }, headers)
    assert.strictEqual(denied.status, 401, JSON.stringify(denied.json))
    const removed = await post('/api/permissions/rules', { action: 'remove', pattern: 'write_file' }, headers)
    assert.strictEqual(removed.status, 401, JSON.stringify(removed.json))
  }
  const after = await get('/api/permissions')
  assert.strictEqual(after.status, 200)
  assert.deepStrictEqual(after.json.user, before.json.user, 'GET describe unchanged after refused deny/remove attempts')
})

test('changing the redaction settings needs the token', async () => {
  // GET /api/redaction is the unauthenticated read-back oracle: seeded
  // check=true must survive refused attempts to switch it off.
  const auth = { Authorization: `Bearer ${token}` }
  const wrong = { Authorization: `Bearer ${'0'.repeat(64)}` }
  const seeded = await post('/api/redaction/settings', { check: true }, auth)
  assert.strictEqual(seeded.status, 200, JSON.stringify(seeded.json))
  assert.strictEqual(seeded.json.settings.check, true)
  const before = await get('/api/redaction')
  assert.strictEqual(before.status, 200, JSON.stringify(before.json))
  assert.strictEqual(before.json.settings.check, true)
  for (const headers of [{}, wrong]) {
    const refused = await post('/api/redaction/settings', { check: false }, headers)
    assert.strictEqual(refused.status, 401, JSON.stringify(refused.json))
  }
  const after = await get('/api/redaction')
  assert.strictEqual(after.status, 200)
  assert.strictEqual(after.json.settings.check, true, 'redaction check still on after refused attempts')
  assert.deepStrictEqual(after.json.settings, before.json.settings)
})

test('a foreign Origin is refused before the token gate', async () => {
  const r = await post('/api/policy', { rule: { mode: 'local-only' } }, {
    Origin: 'https://evil.example',
    'Sec-Fetch-Site': 'cross-site',
  })
  assert.strictEqual(r.status, 403)
})

test('the pane EventSource stream (GET, Sec-Fetch-Site but no Origin) is not token-gated', async () => {
  // Chromium sends no Origin header on same-origin EventSource GETs; the
  // pane's hub/events stream must still connect (UI audit regression).
  const ac = new AbortController()
  const res = await fetch(`${base}/api/hub/events`, { headers: { 'Sec-Fetch-Site': 'same-origin' }, signal: ac.signal })
  assert.strictEqual(res.status, 200)
  ac.abort()
  const denied = await fetch(`${base}/api/hub/events`, { signal: AbortSignal.timeout(5000) })
  assert.strictEqual(denied.status, 401, 'no pane metadata and no token stays refused')
})

test('reads (GET) stay open to local programs', async () => {
  const res = await fetch(`${base}/api/status`)
  assert.strictEqual(res.status, 200)
})

// GET read-back helper for the settings oracles below (unauthenticated by
// design; named getJson so this file section stands alone at EOF).
async function getJson(p) {
  const res = await fetch(`${base}${p}`)
  return { status: res.status, json: await res.json().catch(() => null) }
}

test('changing the active provider needs the token', async () => {
  const auth = { Authorization: `Bearer ${token}` }
  const wrong = { Authorization: `Bearer ${'0'.repeat(64)}` }
  const seeded = await post('/api/providers', { active: 'local-server' }, auth)
  assert.strictEqual(seeded.status, 200, JSON.stringify(seeded.json))
  assert.strictEqual(seeded.json.active, 'local-server')
  const before = await getJson('/api/providers')
  assert.strictEqual(before.status, 200, JSON.stringify(before.json))
  assert.strictEqual(before.json.active, 'local-server')
  for (const headers of [{}, wrong]) {
    const refused = await post('/api/providers', { active: 'local' }, headers)
    assert.strictEqual(refused.status, 401, JSON.stringify(refused.json))
  }
  const after = await getJson('/api/providers')
  assert.strictEqual(after.status, 200)
  assert.strictEqual(after.json.active, 'local-server', 'active provider unchanged after refused attempts')
})

test('changing the decide config needs the token', async () => {
  const auth = { Authorization: `Bearer ${token}` }
  const wrong = { Authorization: `Bearer ${'0'.repeat(64)}` }
  const seeded = await post('/api/decide/config', { url: 'http://127.0.0.1:8009', model: 'kev-4b' }, auth)
  assert.strictEqual(seeded.status, 200, JSON.stringify(seeded.json))
  assert.deepStrictEqual(seeded.json.config, { url: 'http://127.0.0.1:8009', model: 'kev-4b' })
  const before = await getJson('/api/decide/config')
  assert.strictEqual(before.status, 200, JSON.stringify(before.json))
  assert.deepStrictEqual(before.json.config, seeded.json.config)
  for (const headers of [{}, wrong]) {
    const refused = await post('/api/decide/config', { url: 'https://api.typesafe.example', model: 'jev-latest' }, headers)
    assert.strictEqual(refused.status, 401, JSON.stringify(refused.json))
  }
  const after = await getJson('/api/decide/config')
  assert.strictEqual(after.status, 200)
  assert.deepStrictEqual(after.json.config, before.json.config, 'decide config unchanged after refused attempts')
})

test('gowa remove/install need the token (unload is the valid control)', async () => {
  // Valid control is unload only: remove deletes the model dir and the
  // default action downloads — both deliberate-absent as valid controls.
  // The bundled manifest pins no files, so a bypassed install answers 409
  // (never a network fetch) — the 401-vs-409 status is the discriminator.
  const auth = { Authorization: `Bearer ${token}` }
  const wrong = { Authorization: `Bearer ${'0'.repeat(64)}` }
  const unloaded = await post('/api/decide/gowa', { action: 'unload' }, auth)
  assert.strictEqual(unloaded.status, 200, JSON.stringify(unloaded.json))
  const shape = (m) => ({ status: m.status, installed: m.installed, downloading: m.downloading, loaded: m.loaded })
  const before = await getJson('/api/decide/gowa')
  assert.strictEqual(before.status, 200, JSON.stringify(before.json))
  assert.deepStrictEqual(shape(before.json.model), shape(unloaded.json.model))
  for (const headers of [{}, wrong]) {
    const removed = await post('/api/decide/gowa', { action: 'remove' }, headers)
    assert.strictEqual(removed.status, 401, JSON.stringify(removed.json))
    const installed = await post('/api/decide/gowa', { action: 'install' }, headers)
    assert.strictEqual(installed.status, 401, JSON.stringify(installed.json))
  }
  const after = await getJson('/api/decide/gowa')
  assert.strictEqual(after.status, 200)
  assert.deepStrictEqual(shape(after.json.model), shape(before.json.model), 'gowa status unchanged after refused attempts')
})

test('changing the agent config needs the token', async () => {
  const auth = { Authorization: `Bearer ${token}` }
  const wrong = { Authorization: `Bearer ${'0'.repeat(64)}` }
  const seeded = await post('/api/config/agent', { answerLang: 'de' }, auth)
  assert.strictEqual(seeded.status, 200, JSON.stringify(seeded.json))
  assert.strictEqual(seeded.json.answerLang, 'de')
  const before = await getJson('/api/config/agent')
  assert.strictEqual(before.status, 200, JSON.stringify(before.json))
  assert.strictEqual(before.json.answerLang, 'de')
  for (const headers of [{}, wrong]) {
    const refused = await post('/api/config/agent', { answerLang: 'en' }, headers)
    assert.strictEqual(refused.status, 401, JSON.stringify(refused.json))
  }
  const after = await getJson('/api/config/agent')
  assert.strictEqual(after.status, 200)
  assert.strictEqual(after.json.answerLang, 'de', 'agent config unchanged after refused attempts')
})

test('changing the local-memory budget needs the token', async () => {
  const auth = { Authorization: `Bearer ${token}` }
  const wrong = { Authorization: `Bearer ${'0'.repeat(64)}` }
  const seeded = await post('/api/config/local-memory', { auto: true }, auth)
  assert.strictEqual(seeded.status, 200, JSON.stringify(seeded.json))
  assert.strictEqual(seeded.json.automatic, true)
  const before = await getJson('/api/config/local-memory')
  assert.strictEqual(before.status, 200, JSON.stringify(before.json))
  assert.strictEqual(before.json.automatic, true)
  for (const headers of [{}, wrong]) {
    const refused = await post('/api/config/local-memory', { gb: 9999 }, headers)
    assert.strictEqual(refused.status, 401, JSON.stringify(refused.json))
  }
  const after = await getJson('/api/config/local-memory')
  assert.strictEqual(after.status, 200)
  assert.strictEqual(after.json.automatic, true, 'local-memory still automatic after refused attempts')
  assert.strictEqual(after.json.gb, before.json.gb)
})

// Workspace last: it repoints the shared engine's working folder for the
// remainder of this file's run, so no later test here may depend on the base.
test('changing the workspace needs the token', async () => {
  const auth = { Authorization: `Bearer ${token}` }
  const wrong = { Authorization: `Bearer ${'0'.repeat(64)}` }
  const seeded = await post('/api/config/workspace', { path: path.join(DATA, 'ws-pin') }, auth)
  assert.strictEqual(seeded.status, 200, JSON.stringify(seeded.json))
  const before = await getJson('/api/workspace')
  assert.strictEqual(before.status, 200, JSON.stringify(before.json))
  assert.strictEqual(before.json.base, seeded.json.base)
  const evil = path.join(DATA, 'ws-evil')
  for (const headers of [{}, wrong]) {
    const refused = await post('/api/config/workspace', { path: evil }, headers)
    assert.strictEqual(refused.status, 401, JSON.stringify(refused.json))
  }
  const after = await getJson('/api/workspace')
  assert.strictEqual(after.status, 200)
  assert.strictEqual(after.json.base, before.json.base, 'workspace base unchanged after refused attempts')
  assert.strictEqual(fs.existsSync(evil), false, 'refused workspace path was never created')
})

test('redaction check/confirm/cancel need the token', async () => {
  const auth = { Authorization: `Bearer ${token}` }
  const wrong = { Authorization: `Bearer ${'0'.repeat(64)}` }
  const before = await getJson('/api/redaction')
  assert.strictEqual(before.status, 200, JSON.stringify(before.json))
  // Valid control is branch-robust: check answers 200 whether or not a
  // review is due in this harness (needed false early-return or review).
  const checked = await post('/api/redaction/check', { text: 'Quarterly report for Acme pin', name: 'pin.txt' }, auth)
  assert.strictEqual(checked.status, 200, JSON.stringify(checked.json))
  for (const headers of [{}, wrong]) {
    const refusedCheck = await post('/api/redaction/check', { text: 'pin secret', name: 'pin.txt' }, headers)
    assert.strictEqual(refusedCheck.status, 401, JSON.stringify(refusedCheck.json))
    const refusedConfirm = await post('/api/redaction/confirm', { id: 'rc_pin_bogus' }, headers)
    assert.strictEqual(refusedConfirm.status, 401, JSON.stringify(refusedConfirm.json))
    const refusedCancel = await post('/api/redaction/cancel', { id: 'rc_pin_bogus' }, headers)
    assert.strictEqual(refusedCancel.status, 401, JSON.stringify(refusedCancel.json))
  }
  // Past-gate discriminators on bogus ids (mutate nothing by construction):
  // confirm throws CHECK_EXPIRED before any learning; cancel no-ops.
  const expired = await post('/api/redaction/confirm', { id: 'rc_pin_bogus' }, auth)
  assert.strictEqual(expired.status, 410, JSON.stringify(expired.json))
  assert.strictEqual(expired.json.code, 'CHECK_EXPIRED')
  const cancelled = await post('/api/redaction/cancel', { id: 'rc_pin_bogus' }, auth)
  assert.strictEqual(cancelled.status, 200, JSON.stringify(cancelled.json))
  assert.strictEqual(cancelled.json.ok, true)
  const after = await getJson('/api/redaction')
  assert.strictEqual(after.status, 200)
  assert.deepStrictEqual(after.json.settings, before.json.settings, 'redaction settings unchanged')
})

test('changing the judge config needs the token', async () => {
  const auth = { Authorization: `Bearer ${token}` }
  const wrong = { Authorization: `Bearer ${'0'.repeat(64)}` }
  const seeded = await post('/api/config/judge', { enabled: false }, auth)
  assert.strictEqual(seeded.status, 200, JSON.stringify(seeded.json))
  assert.strictEqual(seeded.json.enabled, false)
  const before = await getJson('/api/config/judge')
  assert.strictEqual(before.status, 200, JSON.stringify(before.json))
  assert.strictEqual(before.json.enabled, false)
  for (const headers of [{}, wrong]) {
    const refused = await post('/api/config/judge', { enabled: true }, headers)
    assert.strictEqual(refused.status, 401, JSON.stringify(refused.json))
  }
  const after = await getJson('/api/config/judge')
  assert.strictEqual(after.status, 200)
  assert.strictEqual(after.json.enabled, false, 'judge still off after refused attempts')
})

// open-ics last: it reseeds the workspace, repointing the shared engine's
// base for the remainder of this file's run.
test('opening a calendar file needs the token (neg-only)', async () => {
  // No valid .ics control: it would exec the OS opener (open / Invoke-Item),
  // which must never run from a test on CI. The valid non-.ics 400 below is
  // the past-gate discriminator — the handler rejects before any exec.
  const auth = { Authorization: `Bearer ${token}` }
  const wrong = { Authorization: `Bearer ${'0'.repeat(64)}` }
  const wsDir = path.join(DATA, 'ws-e4')
  const seeded = await post('/api/config/workspace', { path: wsDir }, auth)
  assert.strictEqual(seeded.status, 200, JSON.stringify(seeded.json))
  const sentinel = path.join(wsDir, 'pin.ics')
  const ICS = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n'
  fs.writeFileSync(sentinel, ICS)
  for (const headers of [{}, wrong]) {
    const refused = await post('/api/workspace/open-ics', { path: 'pin.ics' }, headers)
    assert.strictEqual(refused.status, 401, JSON.stringify(refused.json))
  }
  const pastGate = await post('/api/workspace/open-ics', { path: 'note.txt' }, auth)
  assert.strictEqual(pastGate.status, 400, JSON.stringify(pastGate.json))
  assert.strictEqual(fs.readFileSync(sentinel, 'utf8'), ICS, 'sentinel calendar file untouched')
})

test('mcp servers upsert/remove need the token', async () => {
  const auth = { Authorization: `Bearer ${token}` }
  const wrong = { Authorization: `Bearer ${'0'.repeat(64)}` }
  const entry = (servers) => (servers || []).find((s) => s.name === 'pinprobe')
  // Valid control is spawn-free by construction: a disabled server command
  // is persisted but connectAll skips it, so nothing ever execs.
  const seeded = await post('/api/mcp/servers', { name: 'pinprobe', config: { command: 'nonexistent-pin-probe', enabled: false } }, auth)
  assert.strictEqual(seeded.status, 200, JSON.stringify(seeded.json))
  assert.strictEqual(seeded.json.ok, true)
  const before = await getJson('/api/mcp')
  assert.strictEqual(before.status, 200, JSON.stringify(before.json))
  assert.strictEqual(entry(before.json.servers)?.command, 'nonexistent-pin-probe')
  assert.strictEqual(entry(before.json.servers)?.enabled, false)
  assert.strictEqual(entry(before.json.servers)?.connected, false)
  for (const headers of [{}, wrong]) {
    const refusedUpsert = await post('/api/mcp/servers', { name: 'pinprobe', config: { command: 'evil', enabled: true } }, headers)
    assert.strictEqual(refusedUpsert.status, 401, JSON.stringify(refusedUpsert.json))
    const refusedRemove = await post('/api/mcp/servers/remove', { name: 'pinprobe' }, headers)
    assert.strictEqual(refusedRemove.status, 401, JSON.stringify(refusedRemove.json))
  }
  const afterRefusals = await getJson('/api/mcp')
  assert.strictEqual(afterRefusals.status, 200)
  assert.strictEqual(entry(afterRefusals.json.servers)?.command, 'nonexistent-pin-probe', 'server config unchanged after refused overwrite')
  assert.strictEqual(entry(afterRefusals.json.servers)?.enabled, false, 'server still disabled after refused attempts')
  const removed = await post('/api/mcp/servers/remove', { name: 'pinprobe' }, auth)
  assert.strictEqual(removed.status, 200, JSON.stringify(removed.json))
  assert.strictEqual(removed.json.ok, true)
  const afterRemove = await getJson('/api/mcp')
  assert.strictEqual(afterRemove.status, 200)
  assert.strictEqual(entry(afterRemove.json.servers), undefined, 'server gone after valid remove')
})

test('plan approve/decide/update/run need the token', async () => {
  const auth = { Authorization: `Bearer ${token}` }
  const wrong = { Authorization: `Bearer ${'0'.repeat(64)}` }
  // Seed fixture (only fixture): plan files are plain DATA/plans/<id>.json,
  // re-read per call, so the test process seed is visible to the engine.
  fs.mkdirSync(path.join(DATA, 'plans'), { recursive: true })
  const now = new Date().toISOString()
  fs.writeFileSync(path.join(DATA, 'plans', 'pinplan1.json'), JSON.stringify({
    id: 'pinplan1', matterId: null, goal: 'pin seed', documents: [],
    steps: [{ id: 's1', kind: 'checkpoint', title: 'Decide', args: { question: 'Go?' }, status: 'waiting', dependsOn: [] }],
    notes: [], status: 'proposed', createdAt: now, updatedAt: now,
  }))
  const before = await getJson('/api/plans/get?id=pinplan1')
  assert.strictEqual(before.status, 200, JSON.stringify(before.json))
  assert.strictEqual(before.json.plan.status, 'proposed')
  assert.strictEqual(before.json.plan.goal, 'pin seed')
  assert.strictEqual(before.json.plan.steps[0].status, 'waiting')
  for (const headers of [{}, wrong]) {
    const refusedApprove = await post('/api/plans/approve', { id: 'pinplan1' }, headers)
    assert.strictEqual(refusedApprove.status, 401, JSON.stringify(refusedApprove.json))
    // decision 'continue', never 'stop': stop writes a report under the
    // workspace base (outside DATA) — deliberately avoided in-test.
    const refusedDecide = await post('/api/plans/decide', { id: 'pinplan1', stepId: 's1', decision: 'continue' }, headers)
    assert.strictEqual(refusedDecide.status, 401, JSON.stringify(refusedDecide.json))
    const refusedUpdate = await post('/api/plans/update', { id: 'pinplan1', goal: 'evil' }, headers)
    assert.strictEqual(refusedUpdate.status, 401, JSON.stringify(refusedUpdate.json))
    const refusedRun = await post('/api/plans/run', { id: 'pinplan1' }, headers)
    assert.strictEqual(refusedRun.status, 401, JSON.stringify(refusedRun.json))
  }
  const afterRefusals = await getJson('/api/plans/get?id=pinplan1')
  assert.strictEqual(afterRefusals.status, 200)
  assert.strictEqual(afterRefusals.json.plan.status, 'proposed', 'plan still proposed after refused attempts')
  assert.strictEqual(afterRefusals.json.plan.goal, 'pin seed')
  assert.strictEqual(afterRefusals.json.plan.steps[0].status, 'waiting')
  const approved = await post('/api/plans/approve', { id: 'pinplan1' }, auth)
  assert.strictEqual(approved.status, 200, JSON.stringify(approved.json))
  assert.strictEqual(approved.json.plan.status, 'approved')
  const decided = await post('/api/plans/decide', { id: 'pinplan1', stepId: 's1', decision: 'continue' }, auth)
  assert.strictEqual(decided.status, 200, JSON.stringify(decided.json))
  assert.strictEqual(decided.json.plan.steps[0].status, 'done')
  assert.strictEqual(decided.json.plan.steps[0].decision.decision, 'continue')
  const updated = await post('/api/plans/update', { id: 'pinplan1', goal: 'pin edited' }, auth)
  assert.strictEqual(updated.status, 200, JSON.stringify(updated.json))
  assert.strictEqual(updated.json.plan.goal, 'pin edited')
  // Valid run happy path deliberately absent (model steps exec + hooks);
  // bogus-id run is the past-gate discriminator: get() throws before SSE.
  const bogusRun = await post('/api/plans/run', { id: 'no-plan-pin' }, auth)
  assert.strictEqual(bogusRun.status, 400, JSON.stringify(bogusRun.json))
})

test('lists/monitors/grids writes need the token (item134 pin)', async () => {
  // These three families mutate persistent stores behind only the global
  // POST gate (server.js:405): lists create/delete, monitors
  // create/delete/check (check drives a network sweep), grids
  // create/delete/run (run executes the model over SSE). Seed one record
  // per family with the token, snapshot the GET list oracles, then
  // refused writes must leave every oracle unchanged.
  const auth = { Authorization: `Bearer ${token}` }
  const wrong = { Authorization: `Bearer ${'0'.repeat(64)}` }
  const seededList = await post('/api/lists', { title: 'pin134 list' }, auth)
  assert.strictEqual(seededList.status, 200, JSON.stringify(seededList.json))
  const seededMon = await post('/api/monitors', { title: 'pin134 mon', source: { type: 'ris', query: 'pin134' } }, auth)
  assert.strictEqual(seededMon.status, 200, JSON.stringify(seededMon.json))
  const seededGrid = await post('/api/grids', { title: 'pin134 grid', columns: [{ title: 'Pin', prompt: 'pin134 prompt' }], documents: ['pin134.pdf'] }, auth)
  assert.strictEqual(seededGrid.status, 200, JSON.stringify(seededGrid.json))

  const oracle = async () => ({
    lists: (await getJson('/api/lists')).json.lists.map((l) => l.id),
    monitors: (await getJson('/api/monitors')).json.monitors.map((m) => m.id),
    grids: (await getJson('/api/grids')).json.grids.map((g) => g.id),
  })
  const before = await oracle()
  assert.ok(before.lists.includes(seededList.json.list.id), 'seeded list in oracle')
  assert.ok(before.monitors.includes(seededMon.json.monitor.id), 'seeded monitor in oracle')
  assert.ok(before.grids.includes(seededGrid.json.id), 'seeded grid in oracle')

  const refused = async (p, body, headers) => {
    const r = await post(p, body, headers)
    assert.strictEqual(r.status, 401, `${p}: ${JSON.stringify(r.json)}`)
    assert.strictEqual(r.json.error, 'hub token required', `${p}: refusal is the global POST gate`)
  }
  for (const headers of [{}, wrong]) {
    await refused('/api/lists', { title: 'evil134' }, headers)
    await refused('/api/lists/delete', { id: seededList.json.list.id }, headers)
    await refused('/api/monitors', { title: 'evil134', source: { type: 'ris', query: 'evil134' } }, headers)
    await refused('/api/monitors/delete', { id: seededMon.json.monitor.id }, headers)
    await refused('/api/monitors/check', {}, headers)
    await refused('/api/monitors/check', { id: seededMon.json.monitor.id }, headers)
    await refused('/api/grids', { title: 'evil134' }, headers)
    await refused('/api/grids/delete', { id: seededGrid.json.id }, headers)
    // grids/run refused must be the gate's JSON 401, never the SSE stream.
    const run = await fetch(`${base}/api/grids/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ id: seededGrid.json.id }),
    })
    assert.strictEqual(run.status, 401, 'grids/run refused')
    assert.ok(!(run.headers.get('content-type') || '').includes('text/event-stream'), 'grids/run refusal is JSON, not SSE')
    assert.strictEqual((await run.json().catch(() => null))?.error, 'hub token required')
  }
  assert.deepStrictEqual(await oracle(), before, 'refused writes changed no store')

  // Past-gate discriminators: valid token + bogus id reaches the handler
  // and fails there (400), per family. grids/run valid happy control is
  // deliberately absent (executes the model); bogus-id run throws in
  // grid.get before any SSE header, so it discriminates without exec.
  // monitors/check valid control likewise absent (network sweep).
  for (const [p, body] of [
    ['/api/lists/delete', { id: 'bogus134list' }],
    ['/api/monitors/delete', { id: 'bogus134mon' }],
    ['/api/grids/delete', { id: 'bogus134grid' }],
  ]) {
    const r = await post(p, body, auth)
    assert.strictEqual(r.status, 400, `${p}: ${JSON.stringify(r.json)}`)
  }
  const bogusRun = await fetch(`${base}/api/grids/run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...auth },
    body: JSON.stringify({ id: 'bogus134grid' }),
  })
  assert.strictEqual(bogusRun.status, 400)
  assert.ok(!(bogusRun.headers.get('content-type') || '').includes('text/event-stream'), 'bogus run is a JSON 400, not SSE')
})
