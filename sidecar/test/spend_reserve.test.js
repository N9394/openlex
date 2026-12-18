"use strict"
/**
 * Reserve-before-call spend cap (spend.js / llm.js / panel.js).
 *
 * The monthly cap is checked at llm.js `prepare` by RESERVING an upper-bound
 * estimate (input chars x 1 token/char + output maxTokens, priced via
 * priceFor) before the call is sent. The reservation counts toward the cap
 * for every other caller (panel.js turn peek included) until record()
 * settles it with the actual cost; every other exit (run failure, abort,
 * redaction-check throw) releases it in a finally. panel.js keeps its
 * non-reserving peek (`check`).
 *
 * Fixture: token-priced REALISTIC usage — the fake model derives
 * prompt_tokens from the actual request chars (/4) and completion_tokens
 * from the reply (/4); prices pinned €1/M in + €10/M out EUR for gpt-x.
 * Tolerance in the panel pins = the largest single reserve issued in the
 * arm (recorded by wrapping spend.reserve, which llm.js calls through the
 * module object). Reported-cost providers (usage.cost) are NOT covered by
 * the bound — settle still applies their reported cost.
 *
 * The par6/par3 arm is gate-driven, not latency-driven (item121): the fake
 * holds responses until the test observes the expected number of SPEND_CAP
 * reserve throws, so every wave reserve has landed (or been refused) before
 * the first settle can release a hold. A fixed 300ms latency margin raced
 * this ordering under parallel-suite CPU load (CI run 49608611269:
 * stopped:false !== 'cap') — settled actuals (~€0.0003/call) never reach the
 * €0.02 cap, so the cap stop depends entirely on outstanding reserves.
 *
 *   node --test test/spend_reserve.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-spend-reserve-'))
process.env.LEXVAULT_DATA_DIR = DATA
process.env.OPENLEX_KEY_OPENAI = 'sk-test'

const PRICE = { in: 1, out: 10 } // EUR per million tokens, pinned for gpt-x
const requests = []
let latencyMs = 300
let fail400 = false
let gatePromise = null // when armed, the fake holds every response until releaseGate()
let gateRelease = null

function replyFor(body) {
  const sys = body.messages.find((m) => m.role === 'system')?.content || ''
  const user = [...body.messages].reverse().find((m) => m.role === 'user')?.content || ''
  if (/You moderate a panel/.test(sys)) return JSON.stringify({ agreement: [{ point: 'Damage occurred.', cites: ['S1'] }], disagreement: [], stronger: { agent: 'claimant-counsel', why: 'The claimant cites the statute.', cites: ['S1'] }, open: [], quotes: [] })
  const who = /You are ([^.]+)\. Your position/.exec(user)?.[1] || /as ([^:.)]+)[:.)]/.exec(user)?.[1] || ''
  const round = +(/round (\d+) of/.exec(user)?.[1] || 1)
  if (/Claimant/.test(who)) return `Round ${round}: the claimant is owed damages under § 1295 ABGB — „den Ersatz des Schadens zu fordern“.`
  if (/Defendant/.test(who)) return `Round ${round}: no fault, so no claim (§ 1296 ABGB).`
  if (/Devil/.test(who)) return 'Both sides overlook the limitation period.'
  if (/AT law/.test(who)) return 'Austrian law: § 879 ABGB applies.'
  if (/EU law/.test(who)) return 'EU law: Art 6 DSGVO applies.'
  return 'A plain answer with a source § 1 ABGB.'
}

const fake = http.createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', async () => {
    const body = JSON.parse(raw)
    const inChars = body.messages.reduce((n, m) => n + String(m.content || '').length, 0)
    const moderator = /You moderate a panel/.test(body.messages.find((m) => m.role === 'system')?.content || '')
    const rec = { inChars, moderator }
    requests.push(rec)
    if (gatePromise) await gatePromise
    else await new Promise((r) => setTimeout(r, latencyMs))
    if (res.destroyed) return
    if (fail400) { res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: { message: 'bad request: rejected' } })) }
    const content = replyFor(body)
    const usage = { prompt_tokens: Math.ceil(inChars / 4), completion_tokens: Math.ceil(content.length / 4) }
    rec.cost = (usage.prompt_tokens * PRICE.in + usage.completion_tokens * PRICE.out) / 1e6
    if (body.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      return res.end(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\ndata: ${JSON.stringify({ choices: [], usage })}\n\ndata: [DONE]\n\n`)
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message: { content } }], usage }))
  })
})

let spend, panel, policy, llm
let maxReserve = 0
let capThrows = 0
let capWaiter = null
const origReserve = () => {}

/** Arm the fake-server gate: responses are held until releaseGate() (item121). */
function armGate() {
  gatePromise = new Promise((resolve) => { gateRelease = resolve })
}
function releaseGate() {
  const rel = gateRelease
  gatePromise = null
  gateRelease = null
  if (rel) rel()
}
/** Resolve once the reserve wrapper has observed n SPEND_CAP refusals; bounded explicit fail. */
function waitCapThrows(n) {
  return new Promise((resolve, reject) => {
    if (capThrows >= n) return resolve()
    const timer = setTimeout(() => { capWaiter = null; reject(new Error(`gate: expected ${n} SPEND_CAP reserve throws within 15s, saw ${capThrows} (requests=${requests.length})`)) }, 15000)
    capWaiter = () => { if (capThrows >= n) { clearTimeout(timer); capWaiter = null; resolve() } }
  })
}
let writeSeq = 0
const writeUser = (cfg) => {
  // Varying padding: the harness layer cache keys on (mtimeMs, size), and
  // rapid same-size rewrites must never serve a stale layer (item 57 class).
  fs.writeFileSync(path.join(DATA, 'openlex.json'), JSON.stringify(cfg) + ' '.repeat((writeSeq++ % 13) + 1))
}
const pricesCfg = { prices: { 'gpt-x': { input: PRICE.in, output: PRICE.out, currency: 'EUR' } } }
const resetSpend = () => fs.rmSync(path.join(DATA, 'spend'), { recursive: true, force: true })
const monthTally = () => {
  const dir = path.join(DATA, 'spend')
  if (!fs.existsSync(dir)) return 0
  let total = 0
  for (const f of fs.readdirSync(dir)) for (const row of Object.values(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')).byModel || {})) total += row.cost || 0
  return Math.round(total * 1e6) / 1e6
}
const close = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} ≈ ${b}`)

test.before(async () => {
  await new Promise((r) => fake.listen(0, '127.0.0.1', r))
  const settings = require('../src/providers/settings')
  settings.update({ provider: 'openai', overrides: { baseUrl: `http://127.0.0.1:${fake.address().port}/v1`, model: 'gpt-x', nativeTools: false } })
  settings.update({ active: 'openai' })
  fs.mkdirSync(path.join(DATA, 'workspace'), { recursive: true })
  require('../src/workspace').setBase(path.join(DATA, 'workspace'))
  spend = require('../src/spend')
  panel = require('../src/panel')
  policy = require('../src/policy')
  llm = require('../src/llm')
  policy.setRule(null, { mode: 'allow-list', providers: ['openai'] })
  // Record the largest reserve issued (the pin tolerance) per arm, and count
  // SPEND_CAP refusals — the event-driven gate signal for the par arms
  // (item121). llm.js calls require('./spend').reserve(...) through the
  // module object.
  spend.reserve = ((orig) => (provider, o) => {
    try {
      const h = orig(provider, o)
      maxReserve = Math.max(maxReserve, h.amount)
      return h
    } catch (e) {
      if (e && e.code === 'SPEND_CAP') { capThrows++; if (capWaiter) capWaiter() }
      throw e
    }
  })(spend.reserve || origReserve)
})
test.after(() => { fake.close(); fs.rmSync(DATA, { recursive: true, force: true }) })

const SIX = [
  { name: 'claimant-counsel' }, { name: 'defendant-counsel' }, { name: 'devils-advocate' },
  { name: 'researcher', label: 'Researcher AT law', side: 'AT law' },
  { name: 'researcher', label: 'Researcher EU law', side: 'EU law' },
  { name: 'drafter' },
]
const runPanel = (o) => policy.withMatter(null, () => panel.run(o))

test('estimator: upper bound = inChars x 1 tok/char + maxTokens, priced via priceFor', () => {
  writeUser(pricesCfg)
  resetSpend()
  close(spend.estimate({ id: 'openai', model: 'gpt-x' }, { inChars: 4000, maxTokens: 100000 }), 4000 / 1e6 + 100000 * 10 / 1e6)
  assert.strictEqual(spend.estimate({ id: 'local', local: true, model: 'gpt-x' }, { inChars: 4000, maxTokens: 100000 }), 0)
})

test('reserve/peek/settle/release: holds count for other callers, settle swaps estimate for actual', () => {
  writeUser({ ...pricesCfg, spending: { cap: 7 } })
  resetSpend()
  const p = { id: 'openai', model: 'gpt-x' }
  // Peek (check) never reserves: repeated peeks leave the full cap available.
  spend.check(p); spend.check(p); spend.check(p)
  assert.strictEqual(spend.status().reserved, 0)
  const est4 = { inChars: 4000000, maxTokens: 0 } // €4.00 at €1/M in
  const r1 = spend.reserve(p, est4)
  close(r1.amount, 4)
  assert.strictEqual(spend.status().reserved, 4)
  // Effective total €4 < cap €7: a second €4 hold is admitted (peek condition),
  // and from then on peeks and further reserves stop other callers at the cap.
  const r2 = spend.reserve(p, est4)
  assert.strictEqual(spend.status().reserved, 8)
  assert.throws(() => spend.check(p), (e) => e.code === 'SPEND_CAP')
  assert.throws(() => spend.reserve(p, { inChars: 10000, maxTokens: 0 }), (e) => e.code === 'SPEND_CAP')
  // Settle r1 by record(): actual €2 (2M prompt tokens) replaces the €4 hold.
  close(spend.record({ provider: 'openai', model: 'gpt-x', usage: { prompt_tokens: 2000000, completion_tokens: 0 }, reservation: r1 }), 2)
  close(monthTally(), 2)
  assert.strictEqual(spend.status().reserved, 4, 'second hold still outstanding')
  // Release r2 without a call: the hold evaporates, nothing is recorded.
  r2.release()
  assert.strictEqual(spend.status().reserved, 0)
  close(monthTally(), 2)
  // Idempotent: settling/releasing twice changes nothing.
  r1.settle(); r2.release(); r2.settle()
  assert.strictEqual(spend.status().reserved, 0)
  // Headroom is back: a €5 hold fits (tally €2 < cap), then the cap binds again.
  const r3 = spend.reserve(p, { inChars: 5000000, maxTokens: 0 })
  assert.throws(() => spend.reserve(p, { inChars: 10000, maxTokens: 0 }), (e) => e.code === 'SPEND_CAP')
  close(spend.record({ provider: 'openai', model: 'gpt-x', usage: { prompt_tokens: 1000000, completion_tokens: 0 }, reservation: r3 }), 1)
  close(monthTally(), 3)
  assert.strictEqual(spend.status().reserved, 0)
})

test('reserve: local providers and a missing cap never block; holds only exist under a cap', () => {
  resetSpend()
  writeUser({ ...pricesCfg, spending: { cap: 0.01 } })
  spend.record({ provider: 'openai', model: 'gpt-x', usage: { prompt_tokens: 1000000, completion_tokens: 0 } }) // €1 over the cap
  const local = spend.reserve({ id: 'local', local: true, model: 'gpt-x' }, { inChars: 4000, maxTokens: 1000 })
  assert.strictEqual(local.amount, 0)
  local.release()
  assert.doesNotThrow(() => spend.check({ id: 'local', local: true }))
  writeUser(pricesCfg) // no cap
  const free = spend.reserve({ id: 'openai', model: 'gpt-x' }, { inChars: 4000000, maxTokens: 0 })
  close(free.amount, 4)
  assert.strictEqual(spend.status().reserved, 0, 'no cap: nothing is held against it')
  free.settle()
})

test('llm exits release the reservation: run failure, abort, redaction-check throw', async () => {
  writeUser({ ...pricesCfg, spending: { cap: 1 } })
  resetSpend()
  const chat = (o = {}) => policy.withMatter(null, () => llm.chat([{ role: 'user', content: 'hi' }], o))
  // Run failure (provider 400): the reserved hold is released, not leaked.
  fail400 = true
  await assert.rejects(chat())
  fail400 = false
  assert.strictEqual(spend.status().reserved, 0)
  assert.strictEqual(monthTally(), 0)
  // Abort mid-call.
  latencyMs = 600
  const ac = new AbortController()
  const pending = chat({ signal: ac.signal })
  setTimeout(() => ac.abort(), 80)
  await assert.rejects(pending)
  latencyMs = 300
  assert.strictEqual(spend.status().reserved, 0)
  assert.strictEqual(monthTally(), 0)
  // Redaction-check throw (after prepare/reserve, before the run).
  const matters = require('../src/matters')
  const check = require('../src/redaction_check')
  const m = matters.create({ title: 'Reserve redact probe' })
  const g = check.gate(m.id, null)
  assert.ok(g.needed && g.block)
  const before = requests.length
  await assert.rejects(check.within(g, () => policy.withMatter(m.id, () => llm.chat([{ role: 'user', content: 'Please hide the name of Johann Huber in this letter.' }]))), (e) => e.code === 'CHECK_NEEDED')
  assert.strictEqual(requests.length, before, 'nothing was sent')
  assert.strictEqual(spend.status().reserved, 0, 'the redact-throw exit released the hold')
  // The cap is fully available again afterwards.
  const h = spend.reserve({ id: 'openai', model: 'gpt-x' }, { inChars: 900000, maxTokens: 0 })
  assert.strictEqual(spend.status().reserved, 0.9)
  h.release()
})

test('routed retry: the first candidate\'s hold is released before the next candidate reserves', async () => {
  const settings = require('../src/providers/settings')
  process.env.OPENLEX_KEY_AZURE = 'sk-test'
  // Active provider points at a dead port; the fallback route serves the call.
  settings.update({ provider: 'openai', overrides: { baseUrl: 'http://127.0.0.1:1/v1', model: 'gpt-x', nativeTools: false } })
  settings.update({ provider: 'azure', overrides: { baseUrl: `http://127.0.0.1:${fake.address().port}/v1`, model: 'gpt-x', nativeTools: false } })
  writeUser({ ...pricesCfg, spending: { cap: 1 }, routes: { fallback: ['azure'] } })
  policy.setRule(null, { mode: 'allow-list', providers: ['openai', 'azure'] })
  resetSpend()
  requests.length = 0
  try {
    const out = await policy.withMatter(null, () => llm.chat([{ role: 'user', content: 'hi' }]))
    assert.match(out, /plain answer|§ 1 ABGB/)
    assert.strictEqual(requests.length, 1, 'only the fallback candidate was reached')
    assert.strictEqual(spend.status().reserved, 0, 'no leaked hold from the failed candidate')
    assert.ok(monthTally() > 0, 'the successful candidate recorded its actual cost')
  } finally {
    settings.update({ provider: 'openai', overrides: { baseUrl: `http://127.0.0.1:${fake.address().port}/v1`, model: 'gpt-x', nativeTools: false } })
    settings.update({ active: 'openai' })
    policy.setRule(null, { mode: 'allow-list', providers: ['openai'] })
    writeUser(pricesCfg)
  }
})

async function panelArm({ mode, conc, cap, agents, rounds }) {
  writeUser({ ...pricesCfg, ...(cap == null ? {} : { spending: { cap } }), panel: { concurrency: conc } })
  resetSpend()
  requests.length = 0
  maxReserve = 0
  const r = await runPanel({ mode, rounds: rounds || 1, question: 'Is the clause valid?', agents, concurrency: conc })
  return { r, tally: monthTally(), tol: maxReserve, reqs: requests.slice() }
}

/** Parallel arm with the response gate held until every non-admitted turn's
 * reserve has been refused (item121) — order is event-driven, never timed.
 * expectedThrows: conc6 admits 2 of 6 concurrent turns (4 refusals);
 * conc3 admits 2 of the 3 slotted turns (1 refusal sets the cap stop, the
 * queued turns then never start). */
async function panelArmGated({ conc, cap, agents, expectedThrows }) {
  writeUser({ ...pricesCfg, spending: { cap }, panel: { concurrency: conc } })
  resetSpend()
  requests.length = 0
  maxReserve = 0
  capThrows = 0
  capWaiter = null
  armGate()
  let runP
  try {
    runP = runPanel({ mode: 'parallel', rounds: 1, question: 'Is the clause valid?', agents, concurrency: conc })
  } catch (e) {
    releaseGate()
    throw e
  }
  // Observe the panel promise immediately: an early rejection must not become
  // an unhandled rejection (process kill) while the gate wait is pending.
  const settled = runP.then((r) => ({ r }), (e) => ({ e }))
  let waitErr = null
  try { await waitCapThrows(expectedThrows) } catch (e) { waitErr = e }
  releaseGate()
  const s = await settled
  if (waitErr) throw waitErr
  if (s.e) throw s.e
  return { r: s.r, tally: monthTally(), tol: maxReserve, reqs: requests.slice() }
}

test('panel par6/par3: tally <= cap + largest reserve, stopped:"cap", only the admitted wave is sent', async () => {
  for (const conc of [6, 3]) {
    const { r, tally, tol, reqs } = await panelArmGated({ conc, cap: 0.02, agents: SIX, expectedThrows: conc === 6 ? 4 : 1 })
    assert.ok(tol > 0, `conc${conc}: reserves were issued`)
    assert.ok(tally <= 0.02 + tol, `conc${conc}: tally €${tally} <= cap €0.02 + tolerance €${tol}`)
    assert.strictEqual(r.stopped, 'cap', `conc${conc}: panel reports the cap stop`)
    assert.strictEqual(reqs.length, 2, `conc${conc}: exactly the admitted wave was sent (got ${reqs.length})`)
    assert.strictEqual(r.turns.filter((t) => t.text).length, 2, `conc${conc}: admitted turns answered`)
  }
})

test('panel seq control: concurrency 1 runs to completion under the same cap', async () => {
  const { r, tally, tol, reqs } = await panelArm({ mode: 'parallel', conc: 1, cap: 0.02, agents: SIX })
  assert.strictEqual(r.stopped, false)
  assert.strictEqual(reqs.length, 6)
  assert.strictEqual(r.turns.filter((t) => t.text).length, 6)
  assert.ok(tally <= 0.02 + tol, `tally €${tally} <= cap + tolerance €${tol}`)
  close(tally, reqs.reduce((n, q) => n + q.cost, 0), 1e-6)
})

test('panel debate control: moderator is refused at the cap (fallback, zero moderator requests)', async () => {
  const { r, tally, tol, reqs } = await panelArm({ mode: 'debate', conc: 1, cap: 0.004, agents: SIX.slice(0, 2), rounds: 2 })
  assert.strictEqual(r.turns.filter((t) => t.text).length, 4, 'both rounds completed')
  assert.strictEqual(reqs.filter((q) => q.moderator).length, 0, 'no moderator request sent')
  assert.ok(r.summary && r.summary.fallback, 'moderator falls back')
  assert.match(r.summary.note, /limit for online AI/)
  assert.strictEqual(r.stopped, false, 'existing nuance: the fallback does not set stopped:"cap"')
  assert.ok(tally <= 0.004 + tol, `tally €${tally} <= cap + tolerance €${tol}`)
})

test('panel under-cap control: no cap, unchanged full run and tally', async () => {
  const { r, tally, reqs } = await panelArm({ mode: 'parallel', conc: 6, cap: null, agents: SIX })
  assert.strictEqual(r.stopped, false)
  assert.strictEqual(reqs.length, 6)
  assert.strictEqual(r.turns.filter((t) => t.text).length, 6)
  close(tally, reqs.reduce((n, q) => n + q.cost, 0), 1e-6)
})
