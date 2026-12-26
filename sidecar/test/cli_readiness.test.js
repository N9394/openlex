"use strict"
/**
 * F-36: the plain CLI must tell the truth about readiness.
 *
 *   node --test test/cli_readiness.test.js
 *
 * The audit case (Appendix B): status said "model local — local — ready"
 * while `openlex test` failed with HTTP 503 (no local model installed),
 * --ascii still printed a Unicode em dash, and a German app setting did
 * not localize the CLI. Here a stub engine serves exactly those answers;
 * status/providers must combine the one health object (model.health)
 * with the real probe behind `test` — never "ready" when the probe
 * fails — localize by the app setting, and keep --ascii strictly ASCII.
 * Offline: loopback stub, temp data dir, no downloads, no model runs.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const { execFile } = require('node:child_process')

const { assessReadiness, resolveLanguage, asciiSafe } = require('../bin/readiness')

const HEALTH_NOT_INSTALLED = {
  state: 'not-installed', reachable: false, reasonCode: 'not-installed',
  reason: { en: 'No AI model is installed on this computer yet.', de: 'Auf diesem Computer ist noch kein KI-Modell installiert.' },
}
const HEALTH_READY = { state: 'ready', reachable: true, reasonCode: 'ok', reason: { en: 'ready', de: 'bereit' } }
const HEALTH_REMOTE = { state: 'remote', reachable: true, reasonCode: 'ok', reason: { en: 'ready', de: 'bereit' } }
const PROBE_FAIL = { ok: false, error: 'HTTP 503: llm spawn: No local model installed…' }
const PROBE_OK = { ok: true, error: null }

test('assessReadiness: a failing probe always wins (never ready when test fails)', () => {
  // The audit lie: loaded/health look fine, the probe does not.
  assert.strictEqual(assessReadiness({ health: HEALTH_READY, loaded: true, probe: PROBE_FAIL }).ready, false)
  assert.strictEqual(assessReadiness({ health: HEALTH_NOT_INSTALLED, loaded: true, probe: PROBE_FAIL }).ready, false)
  assert.strictEqual(assessReadiness({ health: null, loaded: true, probe: PROBE_FAIL }).ready, false)
  assert.strictEqual(assessReadiness({ health: HEALTH_REMOTE, loaded: true, probe: PROBE_FAIL }).ready, false)
})

test('assessReadiness: ready only when health and probe agree', () => {
  assert.strictEqual(assessReadiness({ health: HEALTH_READY, loaded: true, probe: PROBE_OK }).ready, true)
  assert.strictEqual(assessReadiness({ health: HEALTH_REMOTE, loaded: true, probe: PROBE_OK }).ready, true)
  // Older engine (no health object): the probe alone decides.
  assert.strictEqual(assessReadiness({ health: null, loaded: true, probe: PROBE_OK }).ready, true)
  assert.strictEqual(assessReadiness({ health: null, loaded: false, probe: PROBE_OK }).ready, true)
  // Health alone must not paper over a service that stopped answering.
  assert.strictEqual(assessReadiness({ health: HEALTH_NOT_INSTALLED, loaded: true, probe: PROBE_OK }).ready, false)
  // Remote reachable=false (no key / policy blocks) is not ready even if a bare test would pass.
  assert.strictEqual(assessReadiness({ health: { state: 'remote', reachable: false, reason: { en: 'no', de: 'nein' } }, loaded: true, probe: PROBE_OK }).ready, false)
})

test('assessReadiness: the reason names the probe failure, localized where the engine localized it', () => {
  const r = assessReadiness({ health: HEALTH_NOT_INSTALLED, loaded: true, probe: PROBE_FAIL })
  assert.strictEqual(r.reasonCode, 'probe-failed')
  assert.strictEqual(r.reason.en, PROBE_FAIL.error)
  const h = assessReadiness({ health: HEALTH_NOT_INSTALLED, loaded: false, probe: null })
  assert.strictEqual(h.reason.de, HEALTH_NOT_INSTALLED.reason.de)
})

test('resolveLanguage: flag > env > app setting > locale > German default', () => {
  assert.strictEqual(resolveLanguage({ flag: 'en', envLang: 'de', uiLang: 'de', locale: 'de_DE' }), 'en')
  assert.strictEqual(resolveLanguage({ flag: 'xx', envLang: 'en', uiLang: 'de' }), 'en')
  assert.strictEqual(resolveLanguage({ uiLang: 'de', locale: 'en_US' }), 'de')
  assert.strictEqual(resolveLanguage({ uiLang: null, locale: 'en_US.UTF-8' }), 'en')
  assert.strictEqual(resolveLanguage({ uiLang: null, locale: 'de_DE.UTF-8' }), 'de')
  assert.strictEqual(resolveLanguage({}), 'de')
})

test('asciiSafe: every symbol the CLI used to print becomes plain ASCII', () => {
  const s = 'a — b · c … d → e ✓ ✗ ▸ › ─ │ ä ö ü ß Ä Ö Ü § € “x” ‘y’'
  const out = asciiSafe(s)
  assert.ok(/^[\x20-\x7e]*$/.test(out), `not ASCII: ${out}`)
  assert.strictEqual(asciiSafe('plain'), 'plain')
})

test('assessReadiness: probe failure with no error string is not-ready and never says "ready"', () => {
  const r = assessReadiness({ health: HEALTH_READY, loaded: true, probe: { ok: false, error: null } })
  assert.strictEqual(r.ready, false)
  assert.notStrictEqual(r.reason.en, 'ready')
  assert.notStrictEqual(r.reason.de, 'bereit')
})

// ── integration: the real CLI against a stub engine ─────────────────────

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-cli-ready-'))
const scenario = { health: HEALTH_NOT_INSTALLED, loaded: true, probe: PROBE_FAIL, uiLang: 'de' }

const server = http.createServer((req, res) => {
  const j = (o) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)) }
  if (req.url === '/api/status') return j({
    version: '0.3.0',
    model: { loaded: scenario.loaded, name: 'local', error: null, provider: 'local-server', local: true, health: scenario.health },
  })
  if (req.url === '/api/providers') return j({
    active: 'local-server',
    providers: [
      { id: 'local', label: 'On this computer', labels: { en: 'On this computer', de: 'Auf diesem Computer' }, local: true, needsKey: false, hasKey: null, model: 'Lotus', region: null },
      { id: 'local-server', label: 'Ollama or llama.cpp on this computer', labels: { en: 'Ollama or llama.cpp on this computer', de: 'Ollama oder llama.cpp auf diesem Computer' }, local: true, needsKey: false, hasKey: null, model: 'local', region: null },
    ],
  })
  if (req.url === '/api/providers/test') return j(scenario.probe.ok ? { ok: true, sample: 'Lotus' } : { ok: false, error: scenario.probe.error })
  if (req.url === '/api/config/agent') return j({ uiLang: scenario.uiLang })
  if (req.url === '/api/policy') return j({ default: { mode: 'local-only' }, matters: {}, auditLog: '/tmp/audit.jsonl' })
  res.writeHead(404); res.end('{}')
})

let started = false
async function start() {
  if (started) return
  started = true
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  fs.mkdirSync(path.join(DATA, 'run'), { recursive: true })
  fs.writeFileSync(path.join(DATA, 'run', 'sidecar.json'), JSON.stringify({ url: `http://127.0.0.1:${server.address().port}`, pid: process.pid, version: 'test' }))
}

test.after(() => server.close())

function cli(...args) {
  const env = { ...process.env, LEXVAULT_DATA_DIR: DATA, OPENLEX_DATA_DIR: DATA }
  delete env.OPENLEX_LANG; delete env.OPENLEX_ASCII; delete env.LC_ALL
  env.LANG = 'C.UTF-8'
  return new Promise((resolve) => {
    execFile(process.execPath, [path.join(__dirname, '..', 'bin', 'openlex.js'), ...args], { env, timeout: 30000 },
      (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr }))
  })
}

test('CLI status: loaded=true from the engine still reads not-ready when probe fails (DE app setting)', async () => {
  await start()
  scenario.health = HEALTH_NOT_INSTALLED; scenario.loaded = true; scenario.probe = PROBE_FAIL; scenario.uiLang = 'de'
  const r = await cli('status')
  assert.strictEqual(r.code, 0, r.stderr)
  assert.match(r.stdout, /^Engine\s/m)
  // The real probe failed: the verdict is not ready and names the probe error.
  assert.match(r.stdout, /^Modell\s+local - lokal - nicht bereit:/m)
  assert.ok(!/ - bereit(\s|$)/m.test(r.stdout), `must not claim bereit: ${r.stdout}`)
  assert.ok(!r.stdout.includes('ready'), `must not claim ready: ${r.stdout}`)
})

test('CLI status: a probe failure overrides even a ready health object', async () => {
  await start()
  scenario.health = HEALTH_READY; scenario.loaded = true; scenario.probe = PROBE_FAIL; scenario.uiLang = 'de'
  const r = await cli('status')
  assert.match(r.stdout, /nicht bereit:/)
  assert.ok(!r.stdout.includes('ready'), r.stdout)
})

test('CLI status: ready only when probe passes; English app setting localizes back', async () => {
  await start()
  scenario.health = HEALTH_READY; scenario.loaded = true; scenario.probe = PROBE_OK; scenario.uiLang = 'en'
  const en = await cli('status')
  assert.match(en.stdout, /^engine\s/m)
  assert.match(en.stdout, /local - local - ready$/m)
  scenario.uiLang = 'de'
  const de = await cli('status')
  assert.match(de.stdout, /lokal - bereit$/m)
})

test('CLI providers: the active row carries the same verdict; other rows claim nothing', async () => {
  await start()
  scenario.health = HEALTH_NOT_INSTALLED; scenario.loaded = true; scenario.probe = PROBE_FAIL; scenario.uiLang = 'de'
  const r = await cli('providers')
  assert.strictEqual(r.code, 0, r.stderr)
  const lines = r.stdout.split('\n')
  const active = lines.find((l) => l.startsWith('* local-server'))
  assert.ok(active && active.includes('[nicht bereit]'), active)
  const other = lines.find((l) => l.startsWith('  local'))
  assert.ok(other && !other.includes('bereit'), other)
  assert.match(r.stdout, /\* aktiv\./)
})

test('CLI test+policy: localized words, exit code unchanged', async () => {
  await start()
  scenario.probe = PROBE_FAIL; scenario.uiLang = 'de'
  const t = await cli('test')
  assert.strictEqual(t.code, 1)
  assert.match(t.stdout, /^fehlgeschlagen: HTTP 503/)
  scenario.uiLang = 'en'
  const tEn = await cli('test')
  assert.match(tEn.stdout, /^failed: HTTP 503/)
  scenario.uiLang = 'de'
  const p = await cli('policy')
  assert.match(p.stdout, /^Standard: nur lokal \(nichts verlässt diesen Computer\)$/m)
  assert.match(p.stdout, /^Audit-Protokoll: /m)
})

test('CLI --ascii: status, providers and test output are byte-for-byte ASCII', async () => {
  await start()
  scenario.health = HEALTH_NOT_INSTALLED; scenario.loaded = true; scenario.probe = PROBE_FAIL; scenario.uiLang = 'de'
  for (const cmd of [['status'], ['providers'], ['test']]) {
    const r = await cli(...cmd, '--ascii')
    assert.ok(/^[\x20-\x7e\n\r\t]*$/.test(r.stdout), `${cmd.join(' ')} not ASCII:\n${r.stdout}`)
    assert.ok(/^[\x20-\x7e\n\r\t]*$/.test(r.stderr), `${cmd.join(' ')} stderr not ASCII:\n${r.stderr}`)
  }
  const s = await cli('status', '--ascii')
  assert.match(s.stdout, /nicht bereit: HTTP 503.*No local model installed\.\.\./)
  // Engine-provided text (the probe error, with its Unicode ellipsis) is
  // transliterated too, not just our own strings.
  const t = await cli('test', '--ascii')
  assert.match(t.stdout, /fehlgeschlagen: HTTP 503.*No local model installed\.\.\./)
})

test('CLI --lang: the flag beats the app setting', async () => {
  await start()
  scenario.health = HEALTH_READY; scenario.loaded = true; scenario.probe = PROBE_OK; scenario.uiLang = 'de'
  const r = await cli('status', '--lang', 'en')
  assert.match(r.stdout, /^engine\s/m)
  assert.match(r.stdout, /- ready$/m)
})

test('CLI --json --ascii: output stays valid JSON and ASCII', async () => {
  await start()
  scenario.health = { state: 'not-installed', reachable: false, reasonCode: 'not-installed', reason: { en: 'No AI model installed — “check” …', de: 'Kein KI-Modell — „prüfen“…' } }
  scenario.loaded = true; scenario.probe = PROBE_FAIL; scenario.uiLang = 'de'
  const r = await cli('status', '--json', '--ascii')
  assert.strictEqual(r.code, 0, r.stderr)
  assert.ok(/^[\x20-\x7e\n\r\t]*$/.test(r.stdout), `not ASCII:\n${r.stdout}`)
  const parsed = JSON.parse(r.stdout)
  assert.strictEqual(parsed.model.health.state, 'not-installed')
})
