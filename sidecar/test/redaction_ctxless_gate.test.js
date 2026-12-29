"use strict"
/**
 * Ctx-less redaction gate (item 158 residual; owner decision 2026-12-16 (b)
 * "even after the auto redact a human should still review it"): the
 * workflows / plans / grids / skills HTTP entries used to auto-redact and
 * proceed with no confirmed check. Now, when a check is due
 * (redaction_check.needed) and no confirmed same-matter review is plumbed
 * (body.redactionCheck), they fail closed — SSE CHECK_NEEDED for streamed
 * runs, JSON 409 for plain ones — and no byte reaches the provider.
 *
 *   node --test test/redaction_ctxless_gate.test.js
 *
 * Offline: a real engine subprocess on a throwaway data dir, fake loopback
 * model counting its hits. The automatic contract for bare internal calls
 * (no HTTP entry, policy_entry_selfwrap.test.js) is unchanged.
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const net = require('net')
const os = require('os')
const path = require('path')
const http = require('http')
const { spawn } = require('child_process')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-ctxless-'))
process.env.LEXVAULT_DATA_DIR = DATA
process.env.OPENLEX_KEY_OPENAI = 'sk-test'

let hits = 0
const SKILL_REPLY = '---\nname: test-skill\ntitle: Test Skill\ndescription: A test skill.\ntriggers: [test]\noutput: text\n---\n1. Do the thing.\n2. Report back.\n'
const fake = http.createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', () => {
    hits++
    let content = 'ok'
    try {
      const all = (JSON.parse(raw).messages || []).map((m) => String(m.content || '')).join('\n')
      if (all.includes('Write a SKILL.md')) content = SKILL_REPLY
    } catch { /* keep ok */ }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message: { content } }] }))
  })
})

let child = null
let base = ''
let token = ''
let m1, m2, m3, docFolder

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
    s.on('error', reject)
  })
}
const auth = () => ({ Authorization: `Bearer ${token}` })
async function postJson(p, body) {
  const res = await fetch(`${base}${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...auth() }, body: JSON.stringify(body) })
  return { status: res.status, json: await res.json().catch(() => null) }
}
async function postSse(p, body) {
  const res = await fetch(`${base}${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...auth() }, body: JSON.stringify(body) })
  return { status: res.status, text: await res.text() }
}

test.before(async () => {
  await new Promise((r) => fake.listen(0, '127.0.0.1', r))
  const settings = require('../src/providers/settings')
  settings._setAllowPrivateBaseUrlForTest(true) // fake provider on 127.0.0.1 (item 166-G1 seam)
  settings.update({ provider: 'openai', overrides: { baseUrl: `http://127.0.0.1:${fake.address().port}/v1`, model: 'gpt-test' } })
  settings.update({ active: 'openai' })
  const policy = require('../src/policy')
  policy.setRule(null, { mode: 'allow-list', providers: ['openai'] })
  const ws = require('../src/workspace')
  ws.setBase(path.join(DATA, 'workspace'))
  fs.mkdirSync(path.join(DATA, 'workspace'), { recursive: true })
  fs.writeFileSync(path.join(DATA, 'agent-config.json'), JSON.stringify({ workspace: path.join(DATA, 'workspace') }))
  const matters = require('../src/matters')
  m1 = matters.create({ title: 'Ctxless one', number: 'C-1', client: 'Test' })
  m2 = matters.create({ title: 'Ctxless two', number: 'C-2', client: 'Test' })
  m3 = matters.create({ title: 'Ctxless local', number: 'C-3', client: 'Test' })
  policy.setRule(m3.id, { mode: 'local-only' })
  // A document folder outside the data dir (folder.check refuses the data dir itself).
  docFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-ctxless-docs-'))
  fs.mkdirSync(docFolder, { recursive: true })
  fs.writeFileSync(path.join(docFolder, 'doc.txt'), 'The supplier liability cap is EUR 1 million.')
  // A stored plan fixture (plans/ under the data dir).
  fs.mkdirSync(path.join(DATA, 'plans'), { recursive: true })
  fs.writeFileSync(path.join(DATA, 'plans', 'ctxless-plan.json'), JSON.stringify({
    id: 'ctxless-plan', matterId: m1.id, goal: 'Test goal', status: 'draft',
    steps: [{ id: 's1', kind: 'checkpoint', title: 'Scope', args: { question: 'Proceed?' }, status: 'waiting' }],
    createdAt: '2026-12-16T00:00:00.000Z', updatedAt: '2026-12-16T00:00:00.000Z',
  }))

  const port = await freePort()
  base = `http://127.0.0.1:${port}`
  child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], {
    env: { ...process.env, LEXVAULT_DATA_DIR: DATA, LEXVAULT_SIDECAR_PORT: String(port), OPENLEX_MONITORS: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const deadline = Date.now() + 30000
  for (;;) {
    try { if ((await fetch(`${base}/health`)).ok) break } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error('engine did not come up')
    await new Promise((r) => setTimeout(r, 200))
  }
  token = fs.readFileSync(path.join(DATA, 'run', 'hub.token'), 'utf8').trim()
})
test.after(() => { if (child) child.kill('SIGTERM'); fake.close(); fs.rmSync(DATA, { recursive: true, force: true }) })

/** Prepare (unconfirmed) and confirm a redaction check for a matter, via the API the pane uses. */
async function confirmedReview(matterId) {
  const prep = await postJson('/api/redaction/check', { matterId, message: 'Please review the supplier contract for Acme GmbH.' })
  assert.strictEqual(prep.status, 200, JSON.stringify(prep.json))
  assert.strictEqual(prep.json.needed, true, 'a check is due for this matter')
  const id = prep.json.review.id
  assert.ok(id, 'check id returned')
  const conf = await postJson('/api/redaction/confirm', { id })
  assert.strictEqual(conf.status, 200, JSON.stringify(conf.json))
  return id
}

test('blocked: workflows/run SSE fails closed with CHECK_NEEDED and sends nothing', async () => {
  const before = hits
  const r = await postSse('/api/workflows/run', { type: 'review', matterId: m1.id, folder: docFolder, file: 'doc.txt' })
  assert.match(r.text, /CHECK_NEEDED/)
  assert.match(r.text, /redaction_check/)
  assert.strictEqual(hits, before, 'no byte reached the provider')
})

test('blocked: plans propose answers 409 CHECK_NEEDED and sends nothing', async () => {
  const before = hits
  const r = await postJson('/api/plans', { goal: 'Prepare the closing', matterId: m1.id })
  assert.strictEqual(r.status, 409, JSON.stringify(r.json))
  assert.strictEqual(r.json.code, 'CHECK_NEEDED')
  assert.strictEqual(r.json.redactionCheck, true)
  assert.strictEqual(hits, before)
})

test('blocked: plans/run SSE fails closed and sends nothing', async () => {
  const before = hits
  const r = await postSse('/api/plans/run', { id: 'ctxless-plan' })
  assert.match(r.text, /CHECK_NEEDED/)
  assert.strictEqual(hits, before)
})

test('blocked: grids/run SSE fails closed and sends nothing', async () => {
  const created = await postJson('/api/grids', { matterId: m1.id, title: 'Ctxless grid', columns: [{ label: 'Liability cap' }] })
  assert.strictEqual(created.status, 200, JSON.stringify(created.json))
  const before = hits
  const r = await postSse('/api/grids/run', { id: created.json.id })
  assert.match(r.text, /CHECK_NEEDED/)
  assert.strictEqual(hits, before)
})

test('blocked: skills/draft answers 409 CHECK_NEEDED and sends nothing', async () => {
  const before = hits
  const r = await postJson('/api/skills/draft', { matterId: m1.id, request: 'Write a skill that checks liability caps' })
  assert.strictEqual(r.status, 409, JSON.stringify(r.json))
  assert.strictEqual(r.json.code, 'CHECK_NEEDED')
  assert.strictEqual(hits, before)
})

test('blocked: playbooks/draft answers 409 CHECK_NEEDED and sends nothing', async () => {
  const before = hits
  const r = await postJson('/api/workflows/playbooks/draft', { matterId: m1.id, title: 'Review' })
  assert.strictEqual(r.status, 409, JSON.stringify(r.json))
  assert.strictEqual(r.json.code, 'CHECK_NEEDED')
  assert.strictEqual(hits, before)
})

test('unconfirmed review id does not open the gate; confirmed same-matter review does', async () => {
  const prep = await postJson('/api/redaction/check', { matterId: m1.id, message: 'Draft a skill for Acme GmbH contracts.' })
  const id = prep.json.review.id
  let before = hits
  let r = await postJson('/api/skills/draft', { matterId: m1.id, request: 'Write a skill that checks liability caps', redactionCheck: id })
  assert.strictEqual(r.status, 409, 'an unconfirmed check must not pass')
  assert.strictEqual(hits, before)
  const conf = await postJson('/api/redaction/confirm', { id })
  assert.strictEqual(conf.status, 200, JSON.stringify(conf.json))
  before = hits
  r = await postJson('/api/skills/draft', { matterId: m1.id, request: 'Write a skill that checks liability caps', redactionCheck: id })
  assert.strictEqual(r.status, 200, JSON.stringify(r.json))
  assert.strictEqual(r.json.skill.name, 'test-skill')
  assert.strictEqual(hits, before + 1, 'the confirmed call went out exactly once')
})

test('a confirmed review for another matter does not open the gate', async () => {
  const otherId = await confirmedReview(m2.id)
  const before = hits
  const r = await postJson('/api/skills/draft', { matterId: m1.id, request: 'Write a skill that checks liability caps', redactionCheck: otherId })
  assert.strictEqual(r.status, 409, JSON.stringify(r.json))
  assert.strictEqual(r.json.code, 'CHECK_NEEDED')
  assert.strictEqual(hits, before)
})

test('confirmed review lets a streamed workflow run reach the provider', async () => {
  const id = await confirmedReview(m1.id)
  const before = hits
  const r = await postSse('/api/workflows/run', { type: 'review', matterId: m1.id, folder: docFolder, file: 'doc.txt', redactionCheck: id })
  assert.ok(!/CHECK_NEEDED/.test(r.text), r.text.slice(0, 400))
  assert.ok(hits > before, 'the workflow made its model call after the confirmed check')
})

test('no check due (local-only matter): the gate does not block for redaction reasons', async () => {
  const r = await postJson('/api/skills/draft', { matterId: m3.id, request: 'Write a skill that checks liability caps' })
  assert.notStrictEqual(r.json?.code, 'CHECK_NEEDED', JSON.stringify(r.json))
})
