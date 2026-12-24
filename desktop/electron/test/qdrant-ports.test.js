'use strict'
/**
 * Qdrant port-conflict diagnostics + orphan cleanup (Windows 0.3.0 finding):
 * when ports 16333/16334 were already held by a leftover Qdrant, startup
 * failed with only WARNING lines shown — the real "address already in use
 * (os error 10048)" ERROR line was hidden and the dialog suggested a
 * reinstall, which cannot free a port.
 *
 * Platform-specific process queries are injected in these tests (the
 * module's parsers + the supervisor's _processOwner/_portOwner seams), so
 * the Windows behavior is pinned on any host: a dummy listener stands in
 * for the unrelated holder and a dummy child process for the orphan.
 *
 *   node --test test/qdrant-ports.test.js
 */
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const net = require('net')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')

const qp = require('../sidecars/qdrant-ports')
const Supervisor = require('../sidecars/supervisor')

const ERR_LINE = '2026-12-14T09:31:02.114Z ERROR qdrant::actix::parser: Error while starting REST server: addressed in use: 127.0.0.1:16333 ... os error 10048'
const WARN_LINE = '2026-12-14T09:31:02.114Z WARN  qdrant::config: config file xx not found'

// ── the ERROR line ─────────────────────────────────────────────────────────

test('extractErrorLines surfaces the address-in-use ERROR and drops warnings', () => {
  const lines = [WARN_LINE, ERR_LINE, ERR_LINE, '2026-12-14 INFO  qdrant starting']
  assert.deepStrictEqual(qp.extractErrorLines(lines), [ERR_LINE])
  assert.strictEqual(qp.isAddressInUse(lines), true)
  assert.strictEqual(qp.isAddressInUse([WARN_LINE]), false)
})

test('the dialog reasons lead with the real ERROR line on a port conflict', () => {
  const d = { exists: true, processAlive: false, exit: { code: 1 }, logTail: [WARN_LINE, ERR_LINE], portInUse: true }
  const reasons = qp.qdrantFailureReasons(d, { platform: 'win32' })
  assert.match(reasons[0], /already in use/)
  assert.match(reasons.join('\n'), /os error 10048/)
  // A port conflict is not an install problem: never tell the user to reinstall.
  assert.ok(!/reinstall/i.test(reasons.join('\n')), reasons.join('\n'))
  assert.strictEqual(qp.portConflict(d), true)
})

test('an unrelated owner is named, with a close-it instruction and no reinstall advice', () => {
  const d = {
    exists: true, processAlive: false, exit: { code: 1 }, logTail: [ERR_LINE], portInUse: true,
    portOwner: { pid: 4321, name: 'some-tool.exe', path: 'C:\\Tools\\some-tool.exe' },
  }
  const text = qp.qdrantFailureReasons(d, { platform: 'win32' }).join('\n')
  assert.match(text, /some-tool\.exe/)
  assert.match(text, /4321/)
  assert.match(text, /not OpenLex/)
  assert.ok(!/reinstall OpenLex/.test(text), text)
})

test('our own leftover Qdrant as owner gets a close-the-other-instance instruction', () => {
  const d = {
    exists: true, processAlive: false, logTail: [ERR_LINE], portInUse: true,
    portOwner: { pid: 777, name: 'qdrant.exe', path: 'C:\\Program Files\\OpenLex\\resources\\bin\\qdrant.exe' },
  }
  const text = qp.qdrantFailureReasons(d, { platform: 'win32' }).join('\n')
  assert.match(text, /Another OpenLex/)
  assert.match(text, /777/)
  assert.match(text, /Close that OpenLex/)
})

test('non-port failures keep their existing guidance (missing binary, AV quarantine)', () => {
  const missing = qp.qdrantFailureReasons({ exists: false, binary: 'C:\\x\\qdrant.exe', logTail: [] }, { platform: 'win32' }).join('\n')
  assert.match(missing, /binary is missing/)
  assert.match(missing, /Reinstall/)
  assert.strictEqual(qp.portConflict({ exists: false, logTail: [] }), false)
  const av = qp.qdrantFailureReasons({ exists: true, binary: 'C:\\x\\qdrant.exe', exit: { code: 1 }, logTail: [] }, { platform: 'win32' }).join('\n')
  assert.match(av, /antivirus/)
  // Even with a generic ERROR line in the log, an AV-style exit stays an AV exit.
  const avErr = { exists: true, binary: 'C:\\x\\qdrant.exe', exit: { code: 1 }, logTail: ['2026-12-14 ERROR qdrant::storage: PermissionDenied'] }
  assert.strictEqual(qp.portConflict(avErr), false)
  assert.match(qp.qdrantFailureReasons(avErr, { platform: 'win32' }).join('\n'), /antivirus/)
})

test('a generic ERROR line is not a port conflict (storage guidance preserved)', () => {
  const d = {
    exists: true, processAlive: false, exit: null,
    storageWritable: false, storageError: 'EACCES: permission denied', qdrantData: 'C:\\data\\qdrant',
    logTail: ['2026-12-14 ERROR qdrant::storage: failed to create directory: PermissionDenied'],
  }
  assert.strictEqual(qp.portConflict(d), false)
  const text = qp.qdrantFailureReasons(d, { platform: 'win32' }).join('\n')
  assert.match(text, /can't write to its data folder/)
  assert.ok(!/already in use/.test(text), text)
})

test('a running-but-unresponsive Qdrant keeps the /healthz guidance (not a port conflict)', () => {
  const d = { exists: true, processAlive: true, portInUse: true, logTail: ['2026-12-14 INFO starting'] }
  assert.strictEqual(qp.portConflict(d), false)
  assert.match(qp.qdrantFailureReasons(d, { platform: 'win32' }).join('\n'), /didn't answer \/healthz/)
})

// ── platform parsers ───────────────────────────────────────────────────────

test('parseNetstatWindows finds the LISTENING pid for our port only', () => {
  const out = [
    '  TCP    127.0.0.1:16333        0.0.0.0:0              LISTENING       4321',
    '  TCP    127.0.0.1:16334        0.0.0.0:0              LISTENING       4321',
    '  TCP    127.0.0.1:16333        127.0.0.1:51111        TIME_WAIT       0',
    '  TCP    0.0.0.0:18001          0.0.0.0:0              LISTENING       900',
  ].join('\n')
  assert.strictEqual(qp.parseNetstatWindows(out, 16333), 4321)
  assert.strictEqual(qp.parseNetstatWindows(out, 16334), 4321)
  assert.strictEqual(qp.parseNetstatWindows(out, 18001), 900)
  assert.strictEqual(qp.parseNetstatWindows(out, 6333), null)
})

test('parseSsLinux finds the owning pid from ss -ltnp output', () => {
  const out = 'LISTEN 0 4096 127.0.0.1:16333 0.0.0.0:* users:(("qdrant",pid=2468,fd=12))'
  assert.strictEqual(qp.parseSsLinux(out, 16333), 2468)
  assert.strictEqual(qp.parseSsLinux(out, 16334), null)
})

test('parseProcessInfo reads the Name|ExecutablePath pair; classifyOwner recognizes ours', () => {
  assert.deepStrictEqual(
    qp.parseProcessInfo('qdrant.exe|C:\\Program Files\\OpenLex\\resources\\bin\\qdrant.exe'),
    { name: 'qdrant.exe', path: 'C:\\Program Files\\OpenLex\\resources\\bin\\qdrant.exe' },
  )
  assert.strictEqual(qp.classifyOwner({ name: 'qdrant.exe', path: 'C:\\x\\qdrant.exe' }).isOurs, true)
  assert.strictEqual(qp.classifyOwner({ name: 'OpenLex.exe', path: 'C:\\OpenLex\\OpenLex.exe' }).isOurs, true)
  assert.strictEqual(qp.classifyOwner({ name: 'qdrant', cmdline: '/usr/bin/qdrant --config-path x' }).isOurs, true)
  assert.strictEqual(qp.classifyOwner({ name: 'some-tool.exe', path: 'C:\\Tools\\some-tool.exe' }).isOurs, false)
  assert.strictEqual(qp.classifyOwner(null).isOurs, false)
})

test('classifyOwner uses executable identity only — cmdline and directory names never count (kill gate)', () => {
  // A reused pid running an editor on a qdrant-named file must NOT classify as ours:
  // classifyOwner gates process termination in the orphan cleanup.
  assert.strictEqual(qp.classifyOwner({ name: 'vim', path: '/usr/bin/vim', cmdline: 'vim ~/qdrant-notes.txt' }).isOurs, false)
  assert.strictEqual(qp.classifyOwner({ name: 'tail', path: '/usr/bin/tail', cmdline: 'tail -f openlex.log' }).isOurs, false)
  assert.strictEqual(qp.classifyOwner({ name: 'vim', path: '/home/u/qdrant-notes/vim' }).isOurs, false)
  assert.strictEqual(qp.classifyOwner({ pid: 4242, name: '', path: '' }).isOurs, false)
  assert.strictEqual(qp.classifyOwner({ name: 'qdrant.exe', path: 'C:\\OpenLex\\resources\\bin\\qdrant.exe' }).isOurs, true)
})

test('parseLsof reads the first listening pid', () => {
  assert.strictEqual(qp.parseLsof('2468\n'), 2468)
  assert.strictEqual(qp.parseLsof(''), null)
})

// ── supervisor: port probe, owner lookup, orphan cleanup ───────────────────

function tmpSupervisor() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-qdrant-'))
  const sup = new Supervisor({ paths: { qdrantData: path.join(dir, 'qdrant'), bin: path.join(dir, 'bin'), models: dir, userData: dir }, license: null, modelPath: null })
  fs.mkdirSync(sup.paths.qdrantData, { recursive: true })
  return { sup, dir }
}

test('diagnoseQdrant: ERROR line + addressInUse + named owner (dummy listener verified through _portInUse)', async () => {
  const server = net.createServer()
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  try {
    const { sup, dir } = tmpSupervisor()
    sup._qdrantBinary = __filename // exists, so the diagnosis is about the port, not a missing install
    sup._qdrantLog = [WARN_LINE, ERR_LINE]
    sup._qdrantExit = { code: 1, signal: null }
    sup._portOwner = async () => ({ pid: process.pid, name: 'node', path: process.execPath })
    // Probe the dummy's real port through the supervisor's own helper.
    assert.strictEqual(await sup._portInUse(port), true)
    const free = net.createServer()
    await new Promise((r) => free.listen(0, '127.0.0.1', r))
    const freePort = free.address().port
    await new Promise((r) => free.close(r))
    assert.strictEqual(await sup._portInUse(freePort), false)
    const d = await sup.diagnoseQdrant()
    assert.deepStrictEqual(d.errorLines, [ERR_LINE])
    assert.strictEqual(d.addressInUse, true)
    assert.strictEqual(qp.portConflict(d), true)
    assert.strictEqual(d.portOwner && d.portOwner.name, 'node', 'the holder was identified by name')
    const text = qp.qdrantFailureReasons(d, { platform: 'win32' }).join('\n')
    assert.match(text, /os error 10048/)
    assert.match(text, /node \(PID \d+\)/, 'the port holder is named: ' + text)
    fs.rmSync(dir, { recursive: true, force: true })
  } finally {
    await new Promise((r) => server.close(r))
  }
})

async function spawnDummy() {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  await new Promise((r) => setTimeout(r, 50))
  return child
}
const exited = (child) => new Promise((r) => child.once('exit', r))

test('orphan cleanup: our leftover Qdrant (pidfile + owner match) is killed and the pidfile removed', async () => {
  const { sup, dir } = tmpSupervisor()
  const dummy = await spawnDummy()
  const gone = exited(dummy) // attach before the kill: attaching after can miss the exit event
  try {
    fs.writeFileSync(sup._pidFile(), String(dummy.pid))
    sup._processOwner = async (pid) => (pid === dummy.pid ? { pid, name: 'qdrant.exe', path: 'C:\\OpenLex\\qdrant.exe' } : null)
    const result = await sup._cleanupOrphanQdrant()
    assert.strictEqual(result.action, 'killed')
    assert.strictEqual(result.pid, dummy.pid)
    await gone
    assert.ok(!fs.existsSync(sup._pidFile()), 'pidfile removed')
  } finally {
    try { dummy.kill('SIGKILL') } catch {}
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('orphan cleanup: an unrelated process reusing the pid is never killed', async () => {
  const { sup, dir } = tmpSupervisor()
  const dummy = await spawnDummy()
  try {
    fs.writeFileSync(sup._pidFile(), String(dummy.pid))
    sup._processOwner = async (pid) => (pid === dummy.pid ? { pid, name: 'some-tool.exe', path: 'C:\\Tools\\some-tool.exe' } : null)
    const result = await sup._cleanupOrphanQdrant()
    assert.strictEqual(result.action, 'refused')
    assert.strictEqual(dummy.exitCode, null, 'still running')
    assert.ok(fs.existsSync(sup._pidFile()), 'pidfile kept for the dialog to explain')
  } finally {
    try { dummy.kill('SIGKILL') } catch {}
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('orphan cleanup: a stale pidfile (process gone) is removed without touching anything', async () => {
  const { sup, dir } = tmpSupervisor()
  const dummy = await spawnDummy()
  const pid = dummy.pid
  const gone = exited(dummy)
  dummy.kill('SIGKILL')
  await gone
  fs.writeFileSync(sup._pidFile(), String(pid))
  const result = await sup._cleanupOrphanQdrant()
  assert.strictEqual(result.action, 'stale')
  assert.ok(!fs.existsSync(sup._pidFile()))
  fs.rmSync(dir, { recursive: true, force: true })
})

test('start() cleans the orphan before spawning Qdrant, and _startQdrant records its pid', async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'sidecars', 'supervisor.js'), 'utf8')
  const startBody = src.slice(src.indexOf('async start('), src.indexOf('_applyLocalChoice()'))
  assert.ok(startBody.indexOf('_cleanupOrphanQdrant') > -1 && startBody.indexOf('_cleanupOrphanQdrant') < startBody.indexOf('_startQdrant()'), 'cleanup runs before the spawn')
  assert.match(src, /writeFileSync\(this\._pidFile\(\), String\(child\.pid\)\)/)
})

test('orphan cleanup: owner lookup failure refuses and keeps the pidfile', async () => {
  const { sup, dir } = tmpSupervisor()
  const dummy = await spawnDummy()
  try {
    fs.writeFileSync(sup._pidFile(), String(dummy.pid))
    sup._processOwner = async () => null
    const result = await sup._cleanupOrphanQdrant()
    assert.strictEqual(result.action, 'refused-unknown')
    assert.strictEqual(dummy.exitCode, null, 'still running')
    assert.ok(fs.existsSync(sup._pidFile()), 'pidfile kept')
  } finally {
    try { dummy.kill('SIGKILL') } catch {}
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('orphan cleanup: a kill that does not verify reports kill-failed and keeps the pidfile', async () => {
  const { sup, dir } = tmpSupervisor()
  // Ignores SIGTERM; _pidAlive is stubbed to always say alive, so the kill
  // can never verify — cleanup must report kill-failed, never a false killed.
  const dummy = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: 'ignore' })
  await new Promise((r) => setTimeout(r, 100))
  try {
    fs.writeFileSync(sup._pidFile(), String(dummy.pid))
    sup._pidAlive = () => true
    sup._processOwner = async (pid) => (pid === dummy.pid ? { pid, name: 'qdrant.exe', path: 'C:\\OpenLex\\qdrant.exe' } : null)
    const result = await sup._cleanupOrphanQdrant()
    assert.strictEqual(result.action, 'kill-failed')
    assert.ok(fs.existsSync(sup._pidFile()), 'pidfile kept for retry/dialog')
  } finally {
    try { dummy.kill('SIGKILL') } catch {}
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('stop() removes the pidfile only when it names our Qdrant child', async () => {
  const fakeChild = (pid) => ({ pid, killed: false, kill() { this.killed = true } })
  {
    const { sup, dir } = tmpSupervisor()
    fs.writeFileSync(sup._pidFile(), '424242')
    sup._qdrantChild = fakeChild(424242)
    sup.children = [sup._qdrantChild]
    await sup.stop()
    assert.ok(!fs.existsSync(sup._pidFile()), 'matching pidfile removed')
    assert.strictEqual(sup._qdrantChild, null)
    fs.rmSync(dir, { recursive: true, force: true })
  }
  {
    const { sup, dir } = tmpSupervisor()
    fs.writeFileSync(sup._pidFile(), '111111')
    sup._qdrantChild = fakeChild(222222)
    sup.children = [sup._qdrantChild]
    await sup.stop()
    assert.ok(fs.existsSync(sup._pidFile()), 'foreign pidfile kept (next-start cleanup reclassifies it)')
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('diagnoseQdrant names the holder of 16334 when only the gRPC port is taken', async () => {
  const { sup, dir } = tmpSupervisor()
  sup._qdrantBinary = __filename
  sup._qdrantLog = [ERR_LINE]
  sup._qdrantExit = { code: 1, signal: null }
  sup._portInUse = async (p) => p === 16334
  let queried = null
  sup._portOwner = async (p) => { queried = p; return { pid: 5150, name: 'qdrant.exe', path: 'C:\\OpenLex\\qdrant.exe' } }
  const d = await sup.diagnoseQdrant()
  assert.strictEqual(d.portInUse, false)
  assert.strictEqual(d.grpcPortInUse, true)
  assert.strictEqual(queried, 16334)
  assert.strictEqual(d.portOwner && d.portOwner.pid, 5150)
  const text = qp.qdrantFailureReasons(d, { platform: 'win32' }).join('\n')
  assert.match(text, /ports 16333\/16334 are already in use/)
  assert.match(text, /Another OpenLex/)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('main.js leads with the diagnosis and drops the reinstall advice on a port conflict', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main', 'main.js'), 'utf8')
  assert.match(main, /qdrantFailureReasons\(d/)
  assert.match(main, /portConflict\(d\)/)
  assert.match(main, /Reinstalling will not fix a port conflict/)
})
