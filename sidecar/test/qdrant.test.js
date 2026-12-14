// Direct tests for src/qdrant.js (supervisor-lite: attach-or-spawn).
//
// qdrant.js exports ensureQdrant/isOwned/stop/STORAGE_DIR; writeConfig and
// findBinary are private, so they are pinned through ensureQdrant's
// observable effects (the config file it writes, the binary path it spawns)
// with three stubs, no network and no real Qdrant binary:
//   - a temp HOME/USERPROFILE set before a fresh require (the module
//     captures STORAGE_DIR and, via config.js, QDRANT_BASE/USERDATA_DIRS
//     at load time);
//   - child_process primed in the require cache so the module's
//     destructured spawn is faked (calls recorded, proc is an EventEmitter
//     the test can emit 'exit'/'error' on);
//   - global.fetch replaced per test (/readyz probe/poll scripted).
// The never-ready test also fast-forwards setTimeout so the 40x500ms
// readiness loop does not take 20s of wall clock.
"use strict"

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { EventEmitter } = require('events')

const QDRANT_PATH = require.resolve('../src/qdrant')
const CONFIG_PATH_IN_SRC = require.resolve('../src/config')
const BASE = 'http://127.0.0.1:16399'

const realChildProcess = require('child_process')

class FakeProc extends EventEmitter {
  constructor() {
    super()
    this.killSignals = []
    this.throwOnKill = false
  }
  kill(signal) {
    this.killSignals.push(signal)
    if (this.throwOnKill) throw new Error('kill failed (stub)')
    return true
  }
}

let spawnCalls = []
function fakeSpawn(...args) {
  const proc = new FakeProc()
  spawnCalls.push({ args, proc })
  return proc
}

// Fresh-require qdrant.js under a temp HOME (and a chosen Qdrant URL) with
// the fake spawn primed; env and the require cache are restored after.
// config.js is evicted too: it captures QDRANT_BASE/USERDATA_DIRS at load.
function loadQdrant({ qdrantUrl = BASE } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-qdrant-test-'))
  spawnCalls = []
  const envPatch = {
    HOME: home,
    USERPROFILE: home,
    LEXVAULT_QDRANT_URL: qdrantUrl,
    OPENLEX_QDRANT_URL: undefined,
    // Point APPDATA inside the temp home: deleted, config.js would join ''
    // into cwd-relative USERDATA_DIRS ('lexvault-launcher', …).
    APPDATA: path.join(home, 'AppData'),
  }
  const savedEnv = {}
  for (const k of Object.keys(envPatch)) savedEnv[k] = process.env[k]
  const envKeysBefore = new Set(Object.keys(process.env))
  const cpKey = 'child_process'
  const hadCp = cpKey in require.cache
  const prevCp = require.cache[cpKey]
  let mod, config
  try {
    for (const [k, v] of Object.entries(envPatch)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    require.cache[cpKey] = {
      id: cpKey, filename: cpKey, loaded: true,
      exports: { ...realChildProcess, spawn: fakeSpawn },
    }
    delete require.cache[QDRANT_PATH]
    delete require.cache[CONFIG_PATH_IN_SRC]
    config = require('../src/config')
    mod = require('../src/qdrant')
  } catch (err) {
    fs.rmSync(home, { recursive: true, force: true }) // don't orphan the temp home
    throw err
  } finally {
    delete require.cache[QDRANT_PATH]
    delete require.cache[CONFIG_PATH_IN_SRC]
    if (hadCp) require.cache[cpKey] = prevCp
    else delete require.cache[cpKey]
    // config.js synthesizes LEXVAULT_* from any ambient OPENLEX_* at load;
    // drop keys it added so they do not leak into later tests in this file.
    for (const k of Object.keys(process.env)) if (!envKeysBefore.has(k)) delete process.env[k]
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
  return {
    mod, config, home,
    cleanup() { fs.rmSync(home, { recursive: true, force: true }) },
  }
}

// Scripted fetch: entries are 'ok' | 'bad' (res.ok=false) | 'throw'; the
// last entry repeats once the script is exhausted. Calls are recorded.
function stubFetch(script) {
  const calls = []
  const orig = global.fetch
  global.fetch = async (url, opts) => {
    calls.push({ url, opts })
    const step = script[Math.min(calls.length - 1, script.length - 1)]
    if (step === 'throw') throw new Error('ECONNREFUSED (stub)')
    return { ok: step === 'ok' }
  }
  return { calls, restore() { global.fetch = orig } }
}

function captureConsole() {
  const warns = [], errors = []
  const origWarn = console.warn, origError = console.error
  console.warn = (...a) => warns.push(a)
  console.error = (...a) => errors.push(a)
  return {
    warns, errors,
    restore() { console.warn = origWarn; console.error = origError },
  }
}

const configPathOf = (mod) => path.join(mod.STORAGE_DIR, 'qdrant.yaml')
// Host-platform/ arch binary naming, mirroring qdrant.js — only the host
// branch is exercised on any given runner (darwin/win32/arm64 branches are
// not pinned here).
const platName = () => (process.platform === 'darwin' ? 'darwin' : process.platform === 'win32' ? 'win32' : 'linux')
const archName = () => (process.arch === 'arm64' ? 'arm64' : 'x64')
const extName = () => (process.platform === 'win32' ? '.exe' : '')
const bareBinary = () => `qdrant${extName()}`

test('STORAGE_DIR is <home>/.lexvault/qdrant and nothing is owned before start', () => {
  const { mod, home, cleanup } = loadQdrant()
  try {
    assert.equal(mod.STORAGE_DIR, path.join(home, '.lexvault', 'qdrant'))
    assert.equal(mod.isOwned(), false)
    assert.doesNotThrow(() => mod.stop()) // no proc yet: no-op
  } finally { cleanup() }
})

test('attaches to an already-running Qdrant: no spawn, no config written', async () => {
  const { mod, cleanup } = loadQdrant()
  const fx = stubFetch(['ok'])
  try {
    const res = await mod.ensureQdrant()
    assert.deepEqual(res, { ok: true, owned: false, reason: 'attached to existing Qdrant' })
    assert.equal(spawnCalls.length, 0)
    assert.equal(mod.isOwned(), false)
    assert.equal(fs.existsSync(configPathOf(mod)), false)
    assert.equal(fx.calls.length, 1)
    assert.equal(fx.calls[0].url, BASE + '/readyz')
    assert.ok(fx.calls[0].opts.signal instanceof AbortSignal)
  } finally { fx.restore(); cleanup() }
})

test('spawns and reports spawned when the probe fails but readiness succeeds', async () => {
  const { mod, cleanup } = loadQdrant()
  const fx = stubFetch(['throw', 'ok'])
  process.env.OPENLEX_QDRANT_TEST_MARKER = 'marker-42'
  process.env.QDRANT__TELEMETRY_DISABLED = 'false' // ambient wrong value: the explicit spawn env must win
  const timeouts = []
  const origTimeout = AbortSignal.timeout
  AbortSignal.timeout = (ms) => { timeouts.push(ms); return origTimeout(ms) }
  try {
    const res = await mod.ensureQdrant()
    assert.deepEqual(res, { ok: true, owned: true, reason: 'spawned local Qdrant' })
    assert.equal(mod.isOwned(), true)
    assert.equal(spawnCalls.length, 1)
    const [bin, args, opts] = spawnCalls[0].args
    // Bare-name PATH fallback — unless a developer has staged a real binary
    // in the repo dev/installed layout, in which case that file is found first.
    const repoCandidates = [
      path.join(__dirname, '..', 'bin', `qdrant-${platName()}-${archName()}${extName()}`),
      path.join(__dirname, '..', 'bin', bareBinary()),
      path.join(__dirname, '..', '..', 'bin', `qdrant-${platName()}-${archName()}${extName()}`),
      path.join(__dirname, '..', '..', 'bin', bareBinary()),
    ]
    const staged = repoCandidates.find((c) => { try { return fs.statSync(c).isFile() } catch { return false } })
    assert.equal(bin, staged ?? bareBinary())
    assert.deepEqual(args, ['--config-path', configPathOf(mod)])
    assert.equal(opts.stdio, 'ignore')
    assert.equal(opts.windowsHide, true)
    assert.equal(opts.env.QDRANT__TELEMETRY_DISABLED, 'true')
    assert.equal(opts.env.OPENLEX_QDRANT_TEST_MARKER, 'marker-42') // process.env carried through
    assert.equal(fx.calls.length, 2) // probe + first poll
    assert.ok(fx.calls.every((c) => c.url === BASE + '/readyz' && c.opts.signal instanceof AbortSignal))
    assert.deepEqual(timeouts, [2500, 2000]) // probe timeout, then per-poll timeout
  } finally {
    AbortSignal.timeout = origTimeout
    delete process.env.OPENLEX_QDRANT_TEST_MARKER
    delete process.env.QDRANT__TELEMETRY_DISABLED
    fx.restore(); cleanup()
  }
})

test('a not-ok probe response also falls through to spawn', async () => {
  const { mod, cleanup } = loadQdrant()
  const fx = stubFetch(['bad', 'ok'])
  try {
    const res = await mod.ensureQdrant()
    assert.deepEqual(res, { ok: true, owned: true, reason: 'spawned local Qdrant' })
    assert.equal(spawnCalls.length, 1)
  } finally { fx.restore(); cleanup() }
})

test('writeConfig writes the exact supervisor config with the QDRANT_BASE port', async () => {
  const { mod, cleanup } = loadQdrant()
  const fx = stubFetch(['throw', 'ok'])
  try {
    await mod.ensureQdrant()
    const expected =
`storage:
  storage_path: ${mod.STORAGE_DIR}/data
  snapshots_path: ${mod.STORAGE_DIR}/snapshots
service:
  host: 127.0.0.1
  http_port: 16399
  enable_cors: false
telemetry_disabled: true
`
    assert.equal(fs.readFileSync(configPathOf(mod), 'utf8'), expected)
  } finally { fx.restore(); cleanup() }
})

test('writeConfig falls back to port 16333 when QDRANT_BASE has no explicit port', async () => {
  const { mod, cleanup } = loadQdrant({ qdrantUrl: 'http://127.0.0.1' })
  const fx = stubFetch(['throw', 'ok'])
  try {
    await mod.ensureQdrant()
    assert.match(fs.readFileSync(configPathOf(mod), 'utf8'), /^  http_port: 16333$/m)
    assert.equal(fx.calls[0].url, 'http://127.0.0.1/readyz')
  } finally { fx.restore(); cleanup() }
})

test('spawn-once guard: a second ensure returns already spawned without re-spawning', async () => {
  const { mod, cleanup } = loadQdrant()
  const fx = stubFetch(['throw', 'ok'])
  try {
    assert.equal((await mod.ensureQdrant()).reason, 'spawned local Qdrant')
    const fx2callsBefore = fx.calls.length
    // Swap the scripted fetch for an always-throwing one (the stub's last
    // entry repeats 'ok', which would take the attach path and mask the guard)
    global.fetch = async (url, opts) => {
      fx.calls.push({ url, opts })
      throw new Error('ECONNREFUSED (stub)')
    }
    const res = await mod.ensureQdrant()
    assert.deepEqual(res, { ok: true, owned: true, reason: 'already spawned' })
    assert.equal(spawnCalls.length, 1)
    assert.equal(fx.calls.length, fx2callsBefore + 1) // probe only, no polling
  } finally { fx.restore(); cleanup() }
})

test('findBinary prefers USERDATA_DIRS order and the arch-specific name (host platform/arch)', async () => {
  const { mod, config, cleanup } = loadQdrant()
  const fx = stubFetch(['throw', 'ok'])
  try {
    const archFile = `qdrant-${platName()}-${archName()}${extName()}`
    const first = config.USERDATA_DIRS[0]
    const last = config.USERDATA_DIRS[config.USERDATA_DIRS.length - 1]
    for (const dir of [first, last]) {
      fs.mkdirSync(path.join(dir, 'bin'), { recursive: true })
      fs.writeFileSync(path.join(dir, 'bin', archFile), 'fake-binary')
    }
    fs.writeFileSync(path.join(first, 'bin', bareBinary()), 'fake-binary')
    await mod.ensureQdrant()
    assert.equal(spawnCalls[0].args[0], path.join(first, 'bin', archFile))
  } finally { fx.restore(); cleanup() }
})

test('findBinary skips directories named like the binary (isFile check)', async () => {
  const { mod, config, cleanup } = loadQdrant()
  const fx = stubFetch(['throw', 'ok'])
  try {
    const archFile = `qdrant-${platName()}-${archName()}${extName()}`
    const first = config.USERDATA_DIRS[0]
    const last = config.USERDATA_DIRS[config.USERDATA_DIRS.length - 1]
    fs.mkdirSync(path.join(first, 'bin', archFile), { recursive: true }) // a directory, not a file
    fs.mkdirSync(path.join(last, 'bin'), { recursive: true })
    fs.writeFileSync(path.join(last, 'bin', bareBinary()), 'fake-binary')
    await mod.ensureQdrant()
    assert.equal(spawnCalls[0].args[0], path.join(last, 'bin', bareBinary()))
  } finally { fx.restore(); cleanup() }
})

test('findBinary finds a binary staged in the dev layout (sidecar/bin)', async (t) => {
  const devBin = path.join(__dirname, '..', 'bin', `qdrant-${platName()}-${archName()}${extName()}`)
  if (fs.existsSync(devBin)) { t.skip('a real dev binary is already staged at sidecar/bin'); return }
  const { mod, cleanup } = loadQdrant()
  const fx = stubFetch(['throw', 'ok'])
  try {
    fs.writeFileSync(devBin, 'fake-binary')
    await mod.ensureQdrant()
    assert.equal(spawnCalls[0].args[0], devBin)
  } finally {
    fs.rmSync(devBin, { force: true })
    fx.restore(); cleanup()
  }
})

test('stop() SIGTERMs the spawned proc and does not itself clear ownership', async () => {
  const { mod, cleanup } = loadQdrant()
  const fx = stubFetch(['throw', 'ok'])
  try {
    await mod.ensureQdrant()
    mod.stop()
    mod.stop() // second stop still just kills; no state change
    assert.deepEqual(spawnCalls[0].proc.killSignals, ['SIGTERM', 'SIGTERM'])
    assert.equal(mod.isOwned(), true) // ownership clears on the exit event, not here
    spawnCalls[0].proc.throwOnKill = true
    assert.doesNotThrow(() => mod.stop()) // a throwing kill is swallowed (try/catch)
    assert.equal(spawnCalls[0].proc.killSignals.length, 3)
  } finally { fx.restore(); cleanup() }
})

test('proc exit clears ownership (with a warning) and the next ensure re-spawns', async () => {
  const { mod, cleanup } = loadQdrant()
  const fx = stubFetch(['throw', 'ok', 'throw', 'ok'])
  const cap = captureConsole()
  try {
    await mod.ensureQdrant()
    spawnCalls[0].proc.emit('exit', 3)
    assert.equal(mod.isOwned(), false)
    assert.deepEqual(cap.warns, [['[qdrant] exited early with code 3']])
    const res = await mod.ensureQdrant()
    assert.deepEqual(res, { ok: true, owned: true, reason: 'spawned local Qdrant' })
    assert.equal(spawnCalls.length, 2)
    assert.equal(mod.isOwned(), true)
    spawnCalls[1].proc.emit('exit', 0) // clean exit warns too (handler has no code check)
    assert.equal(mod.isOwned(), false)
    assert.deepEqual(cap.warns, [['[qdrant] exited early with code 3'], ['[qdrant] exited early with code 0']])
  } finally { cap.restore(); fx.restore(); cleanup() }
})

test('proc error clears ownership (with an error log) and the next ensure re-spawns', async () => {
  const { mod, cleanup } = loadQdrant()
  const fx = stubFetch(['throw', 'ok', 'throw', 'ok'])
  const cap = captureConsole()
  try {
    await mod.ensureQdrant()
    spawnCalls[0].proc.emit('error', new Error('spawn ENOENT'))
    assert.equal(mod.isOwned(), false)
    assert.deepEqual(cap.errors, [['[qdrant] spawn failed:', 'spawn ENOENT']])
    const res = await mod.ensureQdrant()
    assert.deepEqual(res, { ok: true, owned: true, reason: 'spawned local Qdrant' })
    assert.equal(spawnCalls.length, 2)
    assert.equal(mod.isOwned(), true)
  } finally { cap.restore(); fx.restore(); cleanup() }
})

test('never ready: 40 polls then ok:false/owned:true (timers fast-forwarded)', async () => {
  const { mod, cleanup } = loadQdrant()
  const fx = stubFetch(['throw']) // probe and every poll fail
  const realSetTimeout = global.setTimeout
  const delays = []
  global.setTimeout = (fn, ms) => { delays.push(ms); queueMicrotask(fn); return 0 }
  try {
    const res = await mod.ensureQdrant()
    assert.deepEqual(res, { ok: false, owned: true, reason: 'qdrant started but not ready within 20s' })
    assert.equal(spawnCalls.length, 1)
    assert.equal(fx.calls.length, 41) // 1 probe + 40 readiness polls
    assert.deepEqual(delays, Array(40).fill(500)) // 40 x 500ms = the claimed ~20s window
    assert.equal(mod.isOwned(), true)
  } finally {
    global.setTimeout = realSetTimeout
    fx.restore(); cleanup()
  }
})
