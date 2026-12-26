"use strict"
/**
 * The plain CLI commands must not depend on the terminal app (audit
 * F-34/F-35). Installed OpenLex 0.3.0 shipped an engine without tui/, and
 * `openlex ask|review|analyse|record` all crashed with "Cannot find
 * module ...\tui\cli.mjs" because bin/openlex.js borrowed its printers
 * from the TUI unconditionally; `openlex tui` in a terminal dumped help
 * text instead of saying what was wrong.
 *
 * Here the CLI runs from a staged engine copy that has bin/ but NO tui/
 * (the 0.3.0 layout), against a fake engine: every plain command must
 * work. And startTui in a (faked) terminal with no tui/index.mjs must
 * print the honest German repair message — ASCII-only, never a help dump.
 * The packaging side (tui/ actually ships) is pinned in
 * desktop/electron/test/packaging.test.js.
 *
 *   node --test test/cli-no-tui.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')
const { execFile } = require('child_process')

const ROOT = path.join(__dirname, '..')

// ── a fake engine: just enough HTTP for the plain commands ──────────────────

const RECORD = {
  matter: { id: 'm_1', title: 'Fake matter' },
  total: 1,
  entries: [{
    id: 'r1', type: 'request', kind: 'question', at: '2026-10-29T12:02:00.000Z',
    title: 'Question: liability cap?', window: 'Terminal app', left: false, outcome: 'done',
    lines: ['AI: on this computer · 2 calls', 'Result: Answered'],
  }],
  summary: { text: '1 request · record intact' },
  verify: { ok: true },
  nextCursor: null,
}

const sse = (res, events) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  for (const e of events) res.write(`data: ${JSON.stringify(e)}\n\n`)
  res.end()
}

let fake, DATA, ENGINE_BIN, WORK
test.before(async () => {
  fake = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x')
    const json = (o) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)) }
    if (url.pathname === '/api/record') return json(RECORD)
    if (url.pathname === '/api/record/verify') return json({ ok: true, text: 'Record unchanged.', fingerprint: 'ab12 cd34', files: [{ name: 'Audit log', ok: true, entries: 3 }] })
    if (url.pathname === '/api/status') return json({ version: '0.0.0-test', model: { name: 'fake', local: true, loaded: true } })
    if (url.pathname === '/api/folder') return json({ ok: true, path: url.searchParams.get('path') || WORK, short: 'work', documents: 1 })
    if (url.pathname === '/api/chat') return sse(res, [
      { type: 'model', provider: 'anthropic', label: 'Claude (Anthropic, EU)', model: 'claude-x', local: false, region: 'eu', redacted: true },
      { type: 'skill', name: 'analyse', title: 'Analyse a document' },
      { type: 'warning', message: 'Firm checklist could not be loaded; continuing without it.' },
      { type: 'step', tool: 'search_law' },
      { type: 'text', text: 'The cap is enforceable.' },
      { type: 'done' },
    ])
    if (url.pathname === '/api/workflows/run') return sse(res, [
      { type: 'progress', index: 1, total: 1, name: 'Lease.docx' },
      { type: 'done', files: ['/ws/Fake matter/analysis.md'], stats: { documents: 1 } },
    ])
    res.writeHead(404); res.end('{}')
  })
  await new Promise((r) => fake.listen(0, '127.0.0.1', r))

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-no-tui-'))
  DATA = path.join(dir, 'data')
  WORK = path.join(dir, 'work')
  ENGINE_BIN = path.join(dir, 'engine', 'bin') // staged engine: bin/ only, no tui/
  fs.mkdirSync(ENGINE_BIN, { recursive: true })
  fs.mkdirSync(path.join(dir, 'engine', 'src'), { recursive: true })
  fs.copyFileSync(path.join(ROOT, 'src', 'tls_policy.js'), path.join(dir, 'engine', 'src', 'tls_policy.js'))
  fs.mkdirSync(path.join(DATA, 'run'), { recursive: true })
  fs.mkdirSync(WORK, { recursive: true })
  for (const f of fs.readdirSync(path.join(ROOT, 'bin')).filter((n) => n.endsWith('.js'))) {
    fs.copyFileSync(path.join(ROOT, 'bin', f), path.join(ENGINE_BIN, f))
  }
  assert.ok(!fs.existsSync(path.join(dir, 'engine', 'tui')), 'fixture premise: no tui/ in the staged engine')
  fs.writeFileSync(path.join(DATA, 'run', 'sidecar.json'), JSON.stringify({
    url: `http://127.0.0.1:${fake.address().port}`, pid: process.pid, version: '0.0.0-test',
  }))
  fs.writeFileSync(path.join(WORK, 'contract.txt'), 'The parties agree.')
})
test.after(() => fake.close())

const runCli = (...args) => new Promise((ok) => execFile(process.execPath, [path.join(ENGINE_BIN, 'openlex.js'), ...args], {
  cwd: WORK, env: { ...process.env, OPENLEX_DATA_DIR: DATA, LEXVAULT_DATA_DIR: DATA, OPENLEX_LANG: 'en' },
}, (err, out, errOut) => ok({ out, err: errOut, code: err?.code || 0 })))

test('without tui/: record, ask, analyse, review and status all work (F-35)', async () => {
  let r = await runCli('record', '--matter', 'm_1')
  assert.strictEqual(r.code, 0, r.err)
  assert.match(r.out, /AI record - Fake matter/)
  assert.match(r.out, /Question: liability cap\?/)
  assert.ok(!/Cannot find module|tui[\\/]cli\.mjs/.test(r.err + r.out), 'no missing-module crash')

  r = await runCli('record', '--verify')
  assert.strictEqual(r.code, 0, r.err)
  assert.match(r.out, /Fingerprint:/)

  r = await runCli('ask', 'Is the cap enforceable?')
  assert.strictEqual(r.code, 0, r.err)
  assert.match(r.out, /The cap is enforceable\./, 'the answer still reaches stdout')
  assert.ok(!/Cannot find module/.test(r.err))
  assert.match(r.err, /Analyse a document/, 'skill events still surface in plain output')
  assert.match(r.err, /Firm checklist could not be loaded/)
  assert.match(r.err, /Sent to: Claude \(Anthropic, EU\)/, 'the fallback keeps the where-the-data-went line')

  r = await runCli('analyse', 'contract.txt')
  assert.strictEqual(r.code, 0, r.err)
  assert.match(r.err, /Document 1 of 1: Lease\.docx/)
  assert.match(r.out, /analysis\.md/)
  assert.ok(!/Cannot find module/.test(r.err + r.out))

  r = await runCli('review', '--matter', 'm_1')
  assert.strictEqual(r.code, 0, r.err)
  assert.match(r.err, /Document 1 of 1: Lease\.docx/)

  r = await runCli('status')
  assert.strictEqual(r.code, 0, r.err)
  assert.match(r.out, /engine/)
})

test('a broken or partial tui/ also falls back to plain output (never a crash)', async () => {
  const stage = (tuiFiles) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-broken-tui-'))
    const bin = path.join(dir, 'engine', 'bin')
    fs.mkdirSync(path.join(dir, 'engine', 'tui'), { recursive: true })
    fs.mkdirSync(path.join(dir, 'engine', 'src'), { recursive: true })
    fs.copyFileSync(path.join(ROOT, 'src', 'tls_policy.js'), path.join(dir, 'engine', 'src', 'tls_policy.js'))
    fs.mkdirSync(bin, { recursive: true })
    for (const f of fs.readdirSync(path.join(ROOT, 'bin')).filter((n) => n.endsWith('.js'))) fs.copyFileSync(path.join(ROOT, 'bin', f), path.join(bin, f))
    for (const [name, content] of Object.entries(tuiFiles)) fs.writeFileSync(path.join(dir, 'engine', 'tui', name), content)
    return path.join(bin, 'openlex.js')
  }
  const runStaged = (exe) => new Promise((ok) => execFile(process.execPath, [exe, 'record', '--matter', 'm_1'], {
    cwd: WORK, env: { ...process.env, OPENLEX_DATA_DIR: DATA, LEXVAULT_DATA_DIR: DATA },
  }, (err, out, errOut) => ok({ out, err: errOut, code: err?.code || 0 })))

  // cli.mjs present but importing a sibling that is not there (partial copy).
  let r = await runStaged(stage({ 'cli.mjs': "import { x } from './explain.mjs'\nexport const x2 = x\n" }))
  assert.strictEqual(r.code, 0, r.err)
  assert.match(r.out, /AI record - Fake matter/)
  assert.match(r.err, /could not load the terminal printers/, 'the fallback says so on stderr')

  // cli.mjs present but syntactically broken.
  r = await runStaged(stage({ 'cli.mjs': 'export function broken( {\n' }))
  assert.strictEqual(r.code, 0, r.err)
  assert.match(r.out, /AI record - Fake matter/)
  assert.match(r.err, /could not load the terminal printers/)
})

test('the fallback transliterates instead of deleting non-ASCII letters', () => {
  const { asciiText } = require('../bin/printers')
  assert.strictEqual(asciiText('Kündigung Müller — Verjährung ✓'), 'Kuendigung Mueller - Verjaehrung +')
  assert.strictEqual(asciiText('Straße'), 'Strasse')
})

test('openlex tui without a terminal still refuses politely (not a TTY)', async () => {
  const r = await runCli('tui')
  assert.strictEqual(r.code, 1)
  assert.match(r.err, /interactive terminal/)
  assert.ok(!/Die Terminal-App/.test(r.err), 'the German repair message is for a real terminal')
})

test('openlex tui in a TTY but without tui/index.mjs: honest German failure, never help (F-34)', async () => {
  const cli = require('../bin/openlex')
  let said = ''
  const io = {
    stdin: { isTTY: true }, stdout: { isTTY: true },
    stderr: { write: (s) => { said += s } },
    entry: path.join(os.tmpdir(), 'openlex-definitely-missing', 'tui', 'index.mjs'),
  }
  const before = process.exitCode
  try {
    await cli.startTui({}, io)
    assert.strictEqual(process.exitCode, 1, 'exit code says failure')
    assert.match(said, /^openlex: Die Terminal-App \(TUI\) fehlt in dieser Installation/)
    assert.match(said, /tui\/index\.mjs wurde nicht mitgeliefert/)
    assert.match(said, /Reparatur: OpenLex neu installieren/)
    assert.match(said, /openlex ask/)
    assert.ok(/^openlex: [\x20-\x7E\n]*$/.test(said), `ASCII-only (no mojibake on legacy codepages):\n${said}`)
    assert.ok(!/usage:|openlex matters show/.test(said), 'never a help dump')
    assert.match(cli.tuiMissingMessage(), /Terminal-App \(TUI\) fehlt/)
  } finally { process.exitCode = before }
})
