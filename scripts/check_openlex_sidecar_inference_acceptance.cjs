#!/usr/bin/env node
/**
 * OPENLEX-SIDECAR-INFERENCE-ACCEPTANCE-V1
 * Mode: DEFENSIBILITY
 *
 * Why: the v0.3.4 gate needs inference evidenced end-to-end: first answer,
 * persistence across switching/reopening, and a visible timeout/error/retry.
 * GUI and Word evidence can only come from Windows/macOS, but the sidecar half
 * runs here and can fail on its own: an answer that never persists, an error
 * that is swallowed, or a retry that stays broken.
 *
 * PREREGISTRATION (written before the first recorded run):
 *   Sequence in one throwaway HOME/DATA_DIR, stub OpenAI-compatible provider
 *   (allow-list policy, stub key), two boots:
 *     1. first answer      redaction check -> confirm -> chat; a text event is
 *                          non-empty and the stub was called at least once.
 *     2. session recorded  GET /api/sessions lists the conversation.
 *     3. visible 5xx       stub answers 500; the chat stream carries an error
 *                          event with a message (no hang).
 *     4. visible network   stub destroys the socket; again an error event.
 *     5. retry             stub answers again; the chat returns text again.
 *     6. persistence       reboot on the same DATA_DIR: the session is still
 *                          listed, its answer count did not shrink, and the
 *                          last stored answer equals the last streamed text
 *                          (trailing whitespace trimmed).
 *   Predicted: 1-6 PASS. Timeout is NOT-TESTED: the provider timeout is a
 *   hardcoded 180 s (providers/openai.js:95), so a replay is not bounded; the
 *   network-error case covers the quick failure class instead.
 *   Bar: a check passes only on the recorded response evidence, never on a
 *   claim in a commit message.
 *
 * Method: boot the pinned sidecar (OPENLEX_ROOT or /opt/openlex) on a
 * throwaway DATA_DIR/HOME, drive the HTTP API with fetch, parse the SSE
 * streams, and reboot once. Three runs must classify identically. No product
 * edit, no network beyond 127.0.0.1.
 *
 * Platform: Linux sidecar HTTP. NOT-TESTED here: GUI, Word pane, Windows,
 * macOS, the desktop app, a real model or a real licence server.
 *
 * Modes:
 *   default      run, print per-item verdicts, write the JSON
 *   --json       print the full report
 *   --out FILE   write the report elsewhere
 *   --self-test  pure SSE/verdict checks only (no sidecar)
 */
'use strict'

const fs = require('fs')
const path = require('path')
const os = require('os')
const http = require('http')
const crypto = require('crypto')
const { spawn } = require('child_process')

const ROOT = path.resolve(__dirname, '..')
const OPENLEX = process.env.OPENLEX_ROOT || ROOT
const OUT_JSON = process.env.OUT_JSON || path.join(ROOT, 'state', 'results', 'openlex-sidecar-inference-acceptance-v1.json')
const RUNS = 3
const PORT_BASE = Number(process.env.OPENLEX_ACCEPT_PORT_BASE || 18370)
const HUB = '0123456789abcdef'.repeat(4)
const MARKER = 'ZQACCEPT_STUB_ANSWER_3c1d'

function sha256(v) { return crypto.createHash('sha256').update(v).digest('hex') }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)) }

function git(args) {
  try {
    const { execSync } = require('child_process')
    return execSync(`git -C ${JSON.stringify(OPENLEX)} ${args.join(' ')}`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch { return null }
}

function pinBlock() {
  const head = git(['rev-parse', 'HEAD'])
  const short = git(['rev-parse', '--short', 'HEAD'])
  const dirty = (git(['status', '--porcelain']) || '').split('\n').filter(Boolean)
  let registered = null
  try {
    const { PINS } = require(path.join(ROOT, 'scripts', 'openlex-pins.cjs'))
    const hit = Object.entries(PINS).find(([, p]) => p.sha === head)
    registered = hit ? hit[0] : null
  } catch { /* registry unreadable */ }
  return { root: OPENLEX, head, short, registered_pin: registered, pin_verified: !!registered, dirty_paths: dirty }
}

async function freePort(start) {
  for (let port = start; port < start + 60; port++) {
    try {
      const s = http.createServer()
      await new Promise((resolve, reject) => {
        s.listen(port, '127.0.0.1', () => {
          s.close(() => resolve())
        })
        s.on('error', reject)
      })
      await new Promise((r) => setTimeout(r, 50))
      return port
    } catch { /* busy */ }
  }
  throw new Error('no free port')
}

// ── pure parsing / verdicts ───────────────────────────────────────────

/** Pure: an SSE body -> the parsed `data:` events (a non-JSON line is kept raw). */
function parseSse(text) {
  const events = []
  for (const line of String(text || '').split('\n')) {
    if (!line.startsWith('data: ')) continue
    const payload = line.slice(6)
    try { events.push(JSON.parse(payload)) } catch { events.push({ type: 'raw', raw: payload }) }
  }
  return events
}

/** Pure: the answer text the window received (text events, in order). */
function answerText(events) {
  return events.filter((e) => e.type === 'text').map((e) => String(e.text || '')).join('')
}

/** Pure: the first visible error, or null. */
function firstError(events) {
  const e = events.find((x) => x.type === 'error')
  if (!e) return null
  return { message: String(e.message || '').slice(0, 300), code: e.code || null }
}

/** Pure: per-phase verdicts from observations. */
function verdicts(obs) {
  const out = {}
  out.first_answer = obs.firstAnswer && obs.firstAnswer.text.trim().length > 0 && obs.firstAnswer.stubCalls >= 1 ? 'PASS' : 'FAIL'
  out.session_recorded = obs.sessionListed ? 'PASS' : 'FAIL'
  out.error_visible_5xx = obs.error5xx && obs.error5xx.message ? 'PASS' : 'FAIL'
  out.error_visible_network = obs.errorNetwork && obs.errorNetwork.message ? 'PASS' : 'FAIL'
  out.retry_after_error = obs.retry && obs.retry.text.trim().length > 0 && obs.retry.stubCalls >= 1 ? 'PASS' : 'FAIL'
  out.persists_across_reopen = obs.afterReopen && obs.afterReopen.sessionListed && obs.afterReopen.answers >= obs.answersBeforeReopen ? 'PASS' : 'FAIL'
  out.persisted_answer_matches = obs.afterReopen && obs.retry && obs.afterReopen.lastAnswer.trim() === obs.retry.text.trim() && obs.retry.text.trim().length > 0 ? 'PASS' : 'FAIL'
  out.timeout_visible = 'NOT-TESTED'
  return out
}

/** Pure: the part of a run that must be identical across runs. */
function canonical(run) {
  return { items: run.items, counts: run.counts }
}

// ── stub provider ────────────────────────────────────────────────────

function startStub() {
  const state = { mode: 'ok', calls: [] }
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (d) => { body += d })
    req.on('end', () => {
      state.calls.push({ url: req.url, mode: state.mode, hasAuth: !!req.headers.authorization })
      if (state.mode === 'destroy') { req.socket.destroy(); return }
      if (state.mode === 'fail') {
        res.statusCode = 500
        res.setHeader('content-type', 'application/json')
        return res.end(JSON.stringify({ error: { message: 'stub upstream failure', type: 'server_error' } }))
      }
      res.setHeader('content-type', 'application/json')
      if (String(req.url).includes('embedding')) {
        return res.end(JSON.stringify({ object: 'list', data: [{ object: 'embedding', index: 0, embedding: [0.1, 0.2, 0.3, 0.4] }], model: 'stub-embed' }))
      }
      res.end(JSON.stringify({ id: 'stub', object: 'chat.completion', created: 0, model: 'stub-model', choices: [{ index: 0, message: { role: 'assistant', content: `The answer is ${MARKER}.` }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }))
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, state, close: () => new Promise((r) => server.close(r)) }))
  })
}

// ── sidecar ──────────────────────────────────────────────────────────

async function boot(port, dataDir, home, stubPort) {
  const log = fs.openSync(path.join(home, 'sidecar.log'), 'a')
  const proc = spawn(process.execPath, ['src/server.js'], {
    cwd: path.join(OPENLEX, 'sidecar'),
    env: {
      ...process.env,
      HOME: home,
      LEXVAULT_DATA_DIR: dataDir,
      LEXVAULT_SIDECAR_PORT: String(port),
      LEXVAULT_LLM_URL: `http://127.0.0.1:${stubPort}`,
      LEXVAULT_LLM_URL_STRICT: '1',
      OPENLEX_BIN_DIRS: path.join(home, 'no-bin'),
      OPENLEX_KEY_OPENAI: 'sk-stub',
      NODE_ENV: 'test',
    },
    stdio: ['ignore', log, log],
  })
  for (let i = 0; i < 80; i++) {
    await sleep(250)
    if (proc.exitCode !== null) return { proc, ok: false, reason: `server exited early code=${proc.exitCode}` }
    try { await fetch(`http://127.0.0.1:${port}/api/hub/info`, { signal: AbortSignal.timeout(1500) }); return { proc, ok: true } } catch { /* not up */ }
  }
  return { proc, ok: false, reason: 'server did not answer in 20 s' }
}

async function stop(proc) {
  try { proc.kill('SIGTERM') } catch { /* gone */ }
  await sleep(400)
  try { proc.kill('SIGKILL') } catch { /* gone */ }
}

function readHubToken(dataDir) {
  try { const t = fs.readFileSync(path.join(dataDir, 'run', 'hub.token'), 'utf8').trim(); if (t) return t } catch {}
  return HUB
}
async function post(port, p, body, token) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', Authorization: `Bearer ${token || HUB}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(30000) })
    const text = await r.text()
    return { status: r.status, text, events: parseSse(text) }
  } catch (e) {
    return { status: null, text: `fetch failed: ${e.message}`, events: [], timeout: e.name === 'TimeoutError' }
  }
}

async function getJson(port, p, token) {
  const headers = token ? { Authorization: `Bearer ${token}` } : {}
  const r = await fetch(`http://127.0.0.1:${port}${p}`, { headers, signal: AbortSignal.timeout(10000) })
  return r.json().catch(() => null)
}

// ── one run ─────────────────────────────────────────────────────────

async function oneRun(runIndex) {
  const port = await freePort(PORT_BASE + runIndex * 2)
  const port2 = await freePort(port + 1)
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ol-inference-accept-'))
  const dataDir = path.join(base, 'data')
  const home = path.join(base, 'home')
  fs.mkdirSync(dataDir, { recursive: true })
  fs.mkdirSync(home, { recursive: true })
  const stub = await startStub()
  fs.writeFileSync(path.join(dataDir, 'providers.json'), JSON.stringify({ active: 'openai', overrides: { openai: { baseUrl: `http://127.0.0.1:${stub.port}`, model: 'stub-model' } } }))
  fs.writeFileSync(path.join(dataDir, 'policy.json'), JSON.stringify({ default: { mode: 'allow-list', providers: ['openai'] }, matters: {} }))
  const obs = { answersBeforeReopen: 0 }
  const phases = {}
  let boot1 = null
  let boot2 = null
  try {
    boot1 = await boot(port, dataDir, home, stub.port)
    if (!boot1.ok) return { run: runIndex + 1, boot: 'FAILED', reason: boot1.reason, items: {}, counts: {} }
    const token = readHubToken(dataDir)
    const check = await post(port, '/api/redaction/check', { text: 'Question text for the redaction check.' }, token)
    const reviewId = check.events.length ? null : (JSON.parse(check.text).review || {}).id
    const confirm = await post(port, '/api/redaction/confirm', { id: reviewId, decisions: {} }, token)
    phases.confirm = { status: confirm.status, confirmed: /"status":"confirmed"/.test(confirm.text) }

    let calls = stub.state.calls.length
    const a1 = await post(port, '/api/chat', { message: 'First question for the acceptance run.', redactionCheck: reviewId }, token)
    phases.firstAnswer = { status: a1.status, text: answerText(a1.events), stubCalls: stub.state.calls.length - calls, eventTypes: [...new Set(a1.events.map((e) => e.type))].sort(), error: firstError(a1.events) }

    const sessions = await getJson(port, '/api/sessions', token)
    const sessionId = sessions && sessions.sessions && sessions.sessions[0] ? sessions.sessions[0].id : null
    const one = sessionId ? await getJson(port, `/api/session?id=${encodeURIComponent(sessionId)}`, token) : null
    const messages = one && Array.isArray(one.messages) ? one.messages : []
    phases.session = { listed: !!sessionId, turns: sessions?.sessions?.[0]?.turns ?? null, assistantMessages: messages.filter((m) => m.role === 'assistant').length }
    obs.answersBeforeReopen = phases.session.assistantMessages

    stub.state.mode = 'fail'
    calls = stub.state.calls.length
    const a3 = await post(port, '/api/chat', { message: 'Second question after the stub started failing.', redactionCheck: reviewId }, token)
    phases.error5xx = { status: a3.status, error: firstError(a3.events), stubCalls: stub.state.calls.length - calls, timeout: !!a3.timeout }

    stub.state.mode = 'destroy'
    calls = stub.state.calls.length
    const a4 = await post(port, '/api/chat', { message: 'Third question while the network dies.', redactionCheck: reviewId }, token)
    phases.errorNetwork = { status: a4.status, error: firstError(a4.events), stubCalls: stub.state.calls.length - calls, timeout: !!a4.timeout }

    stub.state.mode = 'ok'
    calls = stub.state.calls.length
    const a5 = await post(port, '/api/chat', { message: 'Fourth question: retry after the failure.', redactionCheck: reviewId }, token)
    phases.retry = { status: a5.status, text: answerText(a5.events), stubCalls: stub.state.calls.length - calls, error: firstError(a5.events) }

    await stop(boot1.proc)
    boot1 = null
    boot2 = await boot(port2, dataDir, home, stub.port)
    if (!boot2.ok) return { run: runIndex + 1, boot: 'REBOOT-FAILED', reason: boot2.reason, items: {}, counts: {} }
    const token2 = readHubToken(dataDir)
    const sessions2 = await getJson(port2, '/api/sessions', token2)
    const session2 = sessions2 && sessions2.sessions && sessions2.sessions.find((s) => s.id === sessionId)
    const one2 = sessionId ? await getJson(port2, `/api/session?id=${encodeURIComponent(sessionId)}`, token2) : null
    const messages2 = one2 && Array.isArray(one2.messages) ? one2.messages : []
    const assistants2 = messages2.filter((m) => m.role === 'assistant')
    phases.afterReopen = { sessionListed: !!session2, answers: assistants2.length, lastAnswer: assistants2.length ? assistants2[assistants2.length - 1].content : '' }

    const items = verdicts({
      firstAnswer: phases.firstAnswer,
      sessionListed: phases.session.listed,
      error5xx: phases.error5xx.error,
      errorNetwork: phases.errorNetwork.error,
      retry: phases.retry,
      afterReopen: phases.afterReopen,
      answersBeforeReopen: obs.answersBeforeReopen,
    })
    const counts = {
      stub_calls: stub.state.calls.length,
      first_answer_stub_calls: phases.firstAnswer.stubCalls,
      error5xx_stub_calls: phases.error5xx.stubCalls,
      errorNetwork_stub_calls: phases.errorNetwork.stubCalls,
      retry_stub_calls: phases.retry.stubCalls,
      answers_before_reopen: obs.answersBeforeReopen,
      answers_after_reopen: phases.afterReopen.answers,
    }
    return { run: runIndex + 1, boot: 'OK', phases, items, counts }
  } finally {
    if (boot1) await stop(boot1.proc)
    if (boot2) await stop(boot2.proc)
    await stub.close()
    fs.rmSync(base, { recursive: true, force: true })
  }
}

// ── self-test / main ────────────────────────────────────────────────

function selfTest() {
  const checks = []
  const t = (name, cond) => checks.push({ name, pass: !!cond })
  const sse = 'data: {"type":"text","text":"hello "}\n\ndata: {"type":"text","text":"world"}\n\ndata: {"type":"done"}\n'
  const ev = parseSse(sse)
  t('parse keeps order', ev.map((e) => e.type).join(',') === 'text,text,done')
  t('answer concatenates', answerText(ev) === 'hello world')
  t('no error in a clean stream', firstError(ev) === null)
  t('error found', firstError([{ type: 'error', message: 'boom' }]).message === 'boom')
  t('raw line kept', parseSse('data: not json\n')[0].type === 'raw')
  const ok = { firstAnswer: { text: 'a', stubCalls: 1 }, sessionListed: true, error5xx: { message: 'x' }, errorNetwork: { message: 'y' }, retry: { text: 'b', stubCalls: 1 }, afterReopen: { sessionListed: true, answers: 2, lastAnswer: 'b' }, answersBeforeReopen: 1 }
  t('all pass', Object.entries(verdicts(ok)).filter(([k]) => k !== 'timeout_visible').every(([, v]) => v === 'PASS'))
  t('timeout is not tested', verdicts(ok).timeout_visible === 'NOT-TESTED')
  t('empty first answer fails', verdicts({ ...ok, firstAnswer: { text: '  ', stubCalls: 1 } }).first_answer === 'FAIL')
  t('no stub call fails', verdicts({ ...ok, firstAnswer: { text: 'a', stubCalls: 0 } }).first_answer === 'FAIL')
  t('missing 5xx error fails', verdicts({ ...ok, error5xx: null }).error_visible_5xx === 'FAIL')
  t('lost session fails persistence', verdicts({ ...ok, afterReopen: { sessionListed: false, answers: 0, lastAnswer: '' } }).persists_across_reopen === 'FAIL')
  t('trailing whitespace tolerated', verdicts({ ...ok, retry: { text: 'b\n', stubCalls: 1 }, afterReopen: { sessionListed: true, answers: 2, lastAnswer: 'b' } }).persisted_answer_matches === 'PASS')
  t('content mismatch fails', verdicts({ ...ok, afterReopen: { sessionListed: true, answers: 2, lastAnswer: 'other' } }).persisted_answer_matches === 'FAIL')
  const runA = { items: { a: 'PASS' }, counts: { c: 1 } }
  t('canonical stable', sha256(JSON.stringify(canonical(runA))) === sha256(JSON.stringify({ items: { a: 'PASS' }, counts: { c: 1 } })))
  const failed = checks.filter((c) => !c.pass)
  for (const c of checks) console.log(`${c.pass ? 'PASS' : 'FAIL'} ${c.name}`)
  console.log(`${checks.length - failed.length}/${checks.length} self-test checks pass`)
  return failed.length === 0
}

async function main() {
  const argv = process.argv.slice(2)
  if (argv.includes('--self-test')) return process.exit(selfTest() ? 0 : 1)

  const pin = pinBlock()
  const runs = []
  for (let i = 0; i < RUNS; i++) runs.push(await oneRun(i))
  const hashes = runs.map((r) => sha256(JSON.stringify(canonical(r))))
  const determinism = { runs: RUNS, sha256: hashes, identical: new Set(hashes).size === 1 }
  const allItems = {}
  for (const key of ['first_answer', 'session_recorded', 'error_visible_5xx', 'error_visible_network', 'retry_after_error', 'persists_across_reopen', 'persisted_answer_matches', 'timeout_visible']) {
    const values = runs.map((r) => (r.items || {})[key] || 'FAIL')
    allItems[key] = values.includes('FAIL') ? 'FAIL' : values.includes('NOT-TESTED') ? 'NOT-TESTED' : 'PASS'
  }
  const failed = Object.entries(allItems).filter(([, v]) => v === 'FAIL').map(([k]) => k)
  const report = {
    measurement: 'OPENLEX-SIDECAR-INFERENCE-ACCEPTANCE-V1',
    mode: 'DEFENSIBILITY',
    no_accuracy_claim: true,
    no_product_edit: true,
    platform: { os: process.platform, node: process.version, gui: 'NOT-TESTED', word: 'NOT-TESTED', windows: 'NOT-TESTED', macos: 'NOT-TESTED' },
    pin,
    runs,
    determinism,
    items: allItems,
    verdict: !determinism.identical || runs.some((r) => r.boot !== 'OK') ? 'NOT-MEASURED' : failed.length ? 'FAIL' : 'PASS',
    failed_items: failed,
    limits: [
      'Stub OpenAI-compatible provider and stub answer: this proves the sidecar pipeline, persistence and error surfaces, not a real model or a real provider.',
      'The 5xx and destroyed-socket cases cover visible errors; a real 180 s timeout is NOT-TESTED (hardcoded at providers/openai.js:95, not bounded).',
      'Linux sidecar HTTP only: the GUI, the Word pane, the desktop app and Windows/macOS are NOT-TESTED.',
      'The redaction check is confirmed programmatically; a human review of the hidden items is not exercised.',
      'One DOCX/Word turn is not exercised; the chat path uses plain text.',
    ],
  }
  const target = argv.includes('--out') ? path.resolve(argv[argv.indexOf('--out') + 1]) : OUT_JSON
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`)
  if (argv.includes('--json')) console.log(JSON.stringify(report, null, 2))
  else {
    console.log(`OPENLEX-SIDECAR-INFERENCE-ACCEPTANCE-V1: ${report.verdict}`)
    for (const [k, v] of Object.entries(allItems)) console.log(`  ${k}: ${v}`)
    console.log(`determinism: ${determinism.identical ? 'IDENTICAL' : 'DIFFERS'} ${hashes.join(' ')}`)
    console.log(`wrote ${path.relative(ROOT, target)}`)
  }
  process.exit(report.verdict === 'NOT-MEASURED' ? 2 : report.verdict === 'FAIL' ? 1 : 0)
}

main()
