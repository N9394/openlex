/**
 * Desktop updater installPending() confirm/spawn path, driven through real
 * Updater.check() against a loopback feed. Pins the "Restart now" (dialog
 * response 0) path, complementing the "Later"/mismatch coverage:
 * the verified pending artifact must reach spawnInstallerAndQuit exactly
 * once and the platform install action must fire exactly once (spawn
 * stubbed; no real installer runs). installPending() must refuse (false,
 * no spawn) when nothing is pending or a macOS install blocker applies.
 * On a real darwin host under plain `node --test`, macAppBundle() is not a
 * .app bundle, so the production blocker correctly applies — the host
 * cases expect that outcome there, and a simulated-darwin case (platform +
 * execPath overridden to a temp .app) exercises the mac spawn path on any
 * host. Electron and child_process are faked by module interception. No
 * network beyond 127.0.0.1. Relies on node:test per-file isolation and
 * in-file sequential execution.
 *
 *   node --test desktop/electron/test/updater_install_pending.test.js
 */
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')
const crypto = require('crypto')
const Module = require('module')

const sha512b64 = (buf) => crypto.createHash('sha512').update(buf).digest('base64')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const HOST = process.platform
function artifactName() {
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
  if (HOST === 'win32') return `OpenLex-9.9.9-windows-${arch}-setup.exe`
  if (HOST === 'darwin') return `OpenLex-9.9.9-mac-${arch}.zip`
  return `OpenLex-9.9.9-linux-${arch}.AppImage`
}

// ── fakes (reset per run) ───────────────────────────────────────────────────
let userData = null
let dialogResponse = 1
let quitCalls = 0
const shownInFolder = []
const spawnCalls = []
const fakeElectron = {
  app: {
    getVersion: () => '1.0.0',
    getPath: () => userData,
    getName: () => 'OpenLex',
    quit: () => { quitCalls += 1 },
  },
  dialog: { showMessageBox: async () => ({ response: dialogResponse }) },
  BrowserWindow: { getAllWindows: () => [] },
  shell: { showItemInFolder: (p) => { shownInFolder.push(p) } },
}
const realChildProcess = require('child_process')
const origLoad = Module._load
Module._load = function (request, ...rest) {
  if (request === 'electron') return fakeElectron
  if (request === 'child_process') {
    return { ...realChildProcess, spawn: (...args) => { spawnCalls.push(args); return { unref() {} } } }
  }
  return origLoad.call(this, request, ...rest)
}
const Updater = require('../main/updater')
test.after(() => { Module._load = origLoad })

function wrapSpawnInstaller(updater) {
  const calls = []
  const orig = updater.spawnInstallerAndQuit.bind(updater)
  updater.spawnInstallerAndQuit = (p) => { calls.push(p); return orig(p) }
  return calls
}

function cleanupSpawnScripts() {
  for (const [, args] of spawnCalls) {
    const script = Array.isArray(args) && args.find((a) => typeof a === 'string' && a.includes('apply-update'))
    if (script) { try { fs.rmSync(path.dirname(script), { recursive: true, force: true }) } catch {} }
  }
}

// Production schedules app.quit() 500 ms after spawning the installer.
// Always drain that timer before the next case resets the fake counters,
// including on assertion-failure paths (finally blocks below).
async function drainQuitTimer() { await sleep(650) }

async function runCheck({ response }) {
  const name = artifactName()
  const body = Buffer.from(`fake-${name}-bytes-${'x'.repeat(64)}`)
  const yml = [
    'version: 9.9.9',
    'files:',
    `  - url: ${name}`,
    `    sha512: ${sha512b64(body)}`,
    `    size: ${body.length}`,
    '',
  ].join('\n')
  const platform = Updater.platformKey()
  let hits = 0
  const server = http.createServer((req, res) => {
    if (req.url === `/api/app/update/${platform}`) { res.writeHead(200, { 'Content-Type': 'text/yaml' }); return res.end(yml) }
    if (req.url === `/api/app/update/${name}`) {
      hits += 1
      res.writeHead(200, { 'Content-Length': body.length })
      return res.end(body)
    }
    res.writeHead(404); return res.end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const feedBaseUrl = `http://127.0.0.1:${server.address().port}/api/app/update`

  userData = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-upd-'))
  dialogResponse = response
  quitCalls = 0
  shownInFolder.length = 0
  spawnCalls.length = 0
  // Deterministic Linux replace-in-place target (never executed: spawn is stubbed).
  // Restored by the caller via restoreAppimage(), or here if runCheck throws
  // before handing off.
  const prevAppimage = process.env.APPIMAGE
  const runningAppImage = path.join(userData, 'OpenLex-running.AppImage')
  process.env.APPIMAGE = runningAppImage
  const restoreAppimage = () => {
    if (prevAppimage === undefined) delete process.env.APPIMAGE; else process.env.APPIMAGE = prevAppimage
  }
  let handedOff = false
  const events = []
  const updater = new Updater({ feedBaseUrl, getToken: () => 'test-token', onEvent: (e) => events.push(e) })
  const installCalls = wrapSpawnInstaller(updater)
  try {
    const result = await updater.check()
    handedOff = true
    return {
      result, updater, events, name, body, installCalls, runningAppImage, restoreAppimage,
      artifactPath: path.join(userData, 'updates', name), hits: () => hits,
    }
  } finally {
    await new Promise((resolve) => server.close(resolve))
    if (!handedOff) {
      restoreAppimage()
      fs.rmSync(userData, { recursive: true, force: true })
    }
  }
}

function assertPlatformSpawnOnce(artifactPath, runningAppImage) {
  assert.strictEqual(spawnCalls.length, 1, 'exactly one platform spawn')
  const [cmd, args, opts] = spawnCalls[0]
  if (HOST === 'win32') {
    assert.strictEqual(cmd, artifactPath, 'Windows spawns the NSIS installer directly')
    assert.deepStrictEqual(args, [])
    assert.strictEqual(opts.detached, true)
    assert.strictEqual(opts.windowsHide, false)
  } else {
    // Non-Windows success hosts are linux here (darwin hosts take the
    // blocker branch; the darwin spawn path is covered by the simulated
    // case below).
    assert.strictEqual(cmd, '/bin/bash')
    const script = fs.readFileSync(args[0], 'utf8')
    assert.ok(script.includes('sleep 2'))
    assert.ok(script.includes(`chmod +x "${artifactPath}"`))
    assert.ok(script.includes(`cp -f "${artifactPath}" "${runningAppImage}"`), 'linux script replaces running AppImage with verified artifact')
    assert.ok(script.includes(`nohup "${runningAppImage}"`), 'linux script re-execs the new AppImage')
  }
}

// On a darwin host under plain node --test the production mac blocker
// applies (the test binary is not inside a .app bundle), so a confirm
// cannot reach the spawn: state stays pending, the blocker is emitted,
// and the verified download is revealed for manual install.
function assertBlockedByMac(hostEvents, artifactPath) {
  const err = hostEvents.find((e) => e.kind === 'error')
  assert.ok(err, 'blocker emitted as error event')
  assert.match(err.error, /not running from an app bundle/)
  assert.match(err.error, /install it by hand/)
  assert.strictEqual(hostEvents.some((e) => e.kind === 'installing'), false)
  assert.deepStrictEqual(shownInFolder, [artifactPath])
}

test('updater: dialog confirm (Restart now) installs the verified pending artifact once', async () => {
  const { result, updater, events, artifactPath, body, installCalls, runningAppImage, hits, restoreAppimage } = await runCheck({ response: 0 })
  try {
    const kinds = events.map((e) => e.kind)
    assert.ok(kinds.includes('ready'))
    assert.strictEqual(updater.pendingArtifactPath, artifactPath)
    assert.deepStrictEqual(fs.readFileSync(artifactPath), body, 'verified artifact untouched (spawn stubbed, not executed)')
    assert.strictEqual(hits(), 1)
    if (HOST === 'darwin') {
      assert.strictEqual(result.state, 'pending', 'mac blocker keeps the update pending under plain node --test')
      assert.deepStrictEqual(installCalls, [])
      assert.deepStrictEqual(spawnCalls, [])
      assertBlockedByMac(events, artifactPath)
    } else {
      assert.strictEqual(result.state, 'installing')
      assert.ok(kinds.indexOf('ready') < kinds.indexOf('installing'), `ready before installing: ${kinds}`)
      assert.strictEqual(kinds[kinds.length - 1], 'installing')
      assert.strictEqual(kinds.includes('error'), false)
      assert.deepStrictEqual(installCalls, [artifactPath], 'spawnInstallerAndQuit invoked once with pending path')
      assertPlatformSpawnOnce(artifactPath, runningAppImage)
      await drainQuitTimer()
      assert.strictEqual(quitCalls, 1, 'app quits after the install action is spawned')
    }
  } finally {
    await drainQuitTimer()
    restoreAppimage()
    cleanupSpawnScripts()
    fs.rmSync(userData, { recursive: true, force: true })
  }
})

test('updater: Later answer stays pending, then installPending() (banner path) spawns once', async () => {
  const { result, updater, events, artifactPath, installCalls, runningAppImage, restoreAppimage } = await runCheck({ response: 1 })
  try {
    assert.strictEqual(result.state, 'pending')
    assert.deepStrictEqual(installCalls, [])
    assert.deepStrictEqual(spawnCalls, [])
    const ok = updater.installPending()
    if (HOST === 'darwin') {
      assert.strictEqual(ok, false)
      assert.deepStrictEqual(installCalls, [])
      assert.deepStrictEqual(spawnCalls, [])
      assertBlockedByMac(events, artifactPath)
    } else {
      assert.strictEqual(ok, true)
      assert.deepStrictEqual(installCalls, [artifactPath])
      assertPlatformSpawnOnce(artifactPath, runningAppImage)
      assert.strictEqual(events.some((e) => e.kind === 'installing'), true)
      await drainQuitTimer()
      assert.strictEqual(quitCalls, 1)
    }
  } finally {
    await drainQuitTimer()
    restoreAppimage()
    cleanupSpawnScripts()
    fs.rmSync(userData, { recursive: true, force: true })
  }
})

test('updater: installPending() with nothing pending is false and spawns nothing', () => {
  userData = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-upd-'))
  quitCalls = 0
  shownInFolder.length = 0
  spawnCalls.length = 0
  const events = []
  const updater = new Updater({ feedBaseUrl: 'http://127.0.0.1:1/api/app/update', getToken: () => 't', onEvent: (e) => events.push(e) })
  const installCalls = wrapSpawnInstaller(updater)
  try {
    assert.strictEqual(updater.installPending(), false)
    assert.deepStrictEqual(installCalls, [])
    assert.deepStrictEqual(spawnCalls, [])
    assert.deepStrictEqual(events, [], 'no installing/error event when nothing pending')
    assert.strictEqual(quitCalls, 0)
    assert.deepStrictEqual(shownInFolder, [])
  } finally {
    fs.rmSync(userData, { recursive: true, force: true })
  }
})

test('updater: mac install blocker refuses installPending (no spawn) and reveals the download', async () => {
  const { result, updater, events, artifactPath, installCalls, restoreAppimage } = await runCheck({ response: 1 })
  const origPlatform = process.platform
  const origExecPath = process.execPath
  try {
    assert.strictEqual(result.state, 'pending')
    // Deterministic precondition for plain-node test hosts: the test binary
    // is not inside a .app bundle, so the darwin branch must hit the
    // "not running from an app bundle" blocker. Assert it directly so an
    // exotic Electron-wrapped invocation fails here with a clear reason.
    assert.match(Updater.macInstallBlocker(Updater.macAppBundle(origExecPath)), /not running from an app bundle/)
    Object.defineProperty(process, 'platform', { value: 'darwin' })
    const ok = updater.installPending()
    assert.strictEqual(ok, false)
    assert.deepStrictEqual(installCalls, [], 'no install action when blocked')
    assert.deepStrictEqual(spawnCalls, [], 'no spawn when blocked')
    assertBlockedByMac(events, artifactPath)
    assert.strictEqual(updater.pendingArtifactPath, artifactPath, 'pending download retained for manual install')
    assert.strictEqual(quitCalls, 0)
  } finally {
    Object.defineProperty(process, 'platform', { value: origPlatform })
    Object.defineProperty(process, 'execPath', { value: origExecPath })
    await drainQuitTimer()
    restoreAppimage()
    cleanupSpawnScripts()
    fs.rmSync(userData, { recursive: true, force: true })
  }
})

test('updater: simulated darwin inside a writable .app spawns the mac updater once', async () => {
  const { result, updater, events, artifactPath, installCalls, restoreAppimage } = await runCheck({ response: 1 })
  const origPlatform = process.platform
  const origExecPath = process.execPath
  try {
    assert.strictEqual(result.state, 'pending')
    // Simulate a packaged macOS run: platform darwin, execPath inside a
    // writable .app under the temp userData dir. installPending() must
    // pass the blocker check and spawn the mac update script (stubbed).
    const bundle = path.join(userData, 'OpenLex.app')
    const fakeExec = path.join(bundle, 'Contents', 'MacOS', 'OpenLex')
    fs.mkdirSync(path.dirname(fakeExec), { recursive: true })
    Object.defineProperty(process, 'platform', { value: 'darwin' })
    Object.defineProperty(process, 'execPath', { value: fakeExec })
    const ok = updater.installPending()
    assert.strictEqual(ok, true)
    assert.deepStrictEqual(installCalls, [artifactPath])
    assert.strictEqual(spawnCalls.length, 1, 'exactly one platform spawn')
    const [cmd, args] = spawnCalls[0]
    assert.strictEqual(cmd, '/bin/bash')
    const script = fs.readFileSync(args[0], 'utf8')
    assert.ok(script.includes(`ZIP='${artifactPath}'`), 'mac script carries the pending artifact path')
    assert.ok(script.includes(`APP='${bundle}'`), 'mac script targets the simulated bundle')
    assert.ok(script.includes('codesign'), 'mac script verifies the new bundle signature')
    assert.strictEqual(events.some((e) => e.kind === 'installing'), true)
    await drainQuitTimer()
    assert.strictEqual(quitCalls, 1)
  } finally {
    Object.defineProperty(process, 'platform', { value: origPlatform })
    Object.defineProperty(process, 'execPath', { value: origExecPath })
    await drainQuitTimer()
    restoreAppimage()
    cleanupSpawnScripts()
    fs.rmSync(userData, { recursive: true, force: true })
  }
})
