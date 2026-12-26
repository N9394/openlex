/**
 * Desktop updater SHA512 gate, driven end-to-end through Updater.check()
 * against a loopback feed. A tampered artifact must be refused before it is
 * promoted to its final path, prompted on, or spawned; a manifest without
 * sha512 must refuse before any artifact request. Electron and spawn are
 * faked by module interception (updater.js loads electron lazily and
 * captures spawn at load). No network beyond 127.0.0.1. Relies on
 * node:test's default per-file subprocess isolation and in-file sequential
 * execution (the module/fs patches and shared fakes are process-wide).
 *
 *   node --test desktop/electron/test/updater_hash_gate.test.js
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
const artifactName = () => {
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
  if (process.platform === 'win32') return `OpenLex-9.9.9-windows-${arch}-setup.exe`
  if (process.platform === 'darwin') return `OpenLex-9.9.9-mac-${arch}.zip`
  return `OpenLex-9.9.9-linux-${arch}.AppImage`
}

// ── fakes (reset per test) ──────────────────────────────────────────────────
let userData = null
let dialogCalls = 0
let dialogResponse = 1
let quitCalls = 0
const spawnCalls = []
const fakeElectron = {
  app: {
    getVersion: () => '1.0.0',
    getPath: () => userData,
    quit: () => { quitCalls += 1 },
  },
  dialog: { showMessageBox: async () => { dialogCalls += 1; return { response: dialogResponse } } },
  BrowserWindow: { getAllWindows: () => [] },
  shell: { showItemInFolder: () => {} },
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

// Record every rename so "promoted before verification" is observable.
const renames = []
const origRenameSync = fs.renameSync
fs.renameSync = (from, to, ...rest) => { renames.push({ from: String(from), to: String(to) }); return origRenameSync(from, to, ...rest) }
test.after(() => { fs.renameSync = origRenameSync })

async function runCheck({ shaMode, preseed }) {
  const name = artifactName()
  const body = Buffer.from(`fake-${name}-bytes-${'x'.repeat(64)}`)
  const goodSha = sha512b64(body)
  const manifestSha = shaMode === 'good' ? goodSha : sha512b64(Buffer.from('different bytes entirely'))
  let artifactHits = 0
  const yml = [
    'version: 9.9.9',
    'files:',
    `  - url: ${name}`,
    ...(shaMode === 'missing' ? [] : [`    sha512: ${manifestSha}`]),
    `    size: ${body.length}`,
    '',
  ].join('\n')
  const platform = Updater.platformKey()
  const server = http.createServer((req, res) => {
    if (req.url === `/api/app/update/${platform}`) { res.writeHead(200, { 'Content-Type': 'text/yaml' }); return res.end(yml) }
    if (req.url === `/api/app/update/${name}`) {
      artifactHits += 1
      if (req.headers.range) { res.writeHead(416); return res.end() }
      res.writeHead(200, { 'Content-Length': body.length })
      return res.end(body)
    }
    res.writeHead(404); return res.end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const feedBaseUrl = `http://127.0.0.1:${server.address().port}/api/app/update`

  userData = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-upd-'))
  dialogCalls = 0; dialogResponse = 1; quitCalls = 0
  spawnCalls.length = 0; renames.length = 0
  const events = []
  const updater = new Updater({ feedBaseUrl, getToken: () => 'test-token', onEvent: (e) => events.push(e) })
  if (preseed) {
    const updatesDir = path.join(userData, 'updates')
    fs.mkdirSync(updatesDir, { recursive: true })
    const partBytes = preseed === 'good-part' ? body : Buffer.alloc(body.length, 'y')
    fs.writeFileSync(path.join(updatesDir, `${name}.part`), partBytes)
  }
  try {
    const result = await updater.check()
    return { result, updater, events, name, body, artifactPath: path.join(userData, 'updates', name), hits: () => artifactHits }
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

test('updater: SHA512 mismatch refuses before promotion, prompt or spawn', async () => {
  const { result, updater, events, artifactPath, hits } = await runCheck({ shaMode: 'bad' })
  try {
    assert.strictEqual(result.state, 'error')
    assert.match(result.error, /SHA512 mismatch/)
    assert.strictEqual(result.code, 'E_SHA512_MISMATCH')
    assert.strictEqual(events.find((e) => e.kind === 'error')?.code, 'E_SHA512_MISMATCH')
    assert.strictEqual(events.some((e) => e.kind === 'ready'), false, 'no ready event on mismatch')
    assert.strictEqual(events.some((e) => e.kind === 'error'), true)
    assert.strictEqual(dialogCalls, 0, 'no install prompt on mismatch')
    assert.deepStrictEqual(spawnCalls, [], 'no installer spawn on mismatch')
    assert.strictEqual(quitCalls, 0)
    assert.strictEqual(updater.pendingArtifactPath, undefined)
    assert.strictEqual(fs.existsSync(artifactPath), false, 'tampered artifact not retained')
    assert.strictEqual(fs.existsSync(artifactPath + '.part'), false, 'tampered .part not retained for resume')
    assert.deepStrictEqual(
      renames.filter((r) => r.to === artifactPath), [],
      'unverified download is never promoted to its final path',
    )
    assert.strictEqual(hits(), 1, 'tampered bytes are not re-requested')
  } finally {
    fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('updater: matching SHA512 proceeds to the prompt with the artifact in place', async () => {
  const { result, updater, events, artifactPath, body, hits } = await runCheck({ shaMode: 'good' })
  try {
    assert.strictEqual(result.state, 'pending')
    assert.strictEqual(result.artifactPath, artifactPath)
    assert.strictEqual(events.some((e) => e.kind === 'ready'), true)
    assert.strictEqual(dialogCalls, 1, 'user was prompted')
    assert.deepStrictEqual(spawnCalls, [], 'Later answer spawns nothing')
    assert.strictEqual(updater.pendingArtifactPath, artifactPath)
    assert.deepStrictEqual(fs.readFileSync(artifactPath), body)
    assert.strictEqual(fs.existsSync(artifactPath + '.part'), false)
    assert.strictEqual(renames.filter((r) => r.to === artifactPath).length, 1, 'verified download promoted exactly once')
    assert.strictEqual(hits(), 1)
  } finally {
    fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('updater: manifest without sha512 refuses before any artifact request', async () => {
  const { result, updater, artifactPath, hits } = await runCheck({ shaMode: 'missing' })
  try {
    assert.strictEqual(result.state, 'error')
    assert.match(result.error, /no sha512/)
    assert.strictEqual(hits(), 0, 'artifact never requested without a checksum')
    assert.strictEqual(dialogCalls, 0)
    assert.deepStrictEqual(spawnCalls, [])
    assert.strictEqual(updater.pendingArtifactPath, undefined)
    assert.strictEqual(fs.existsSync(artifactPath), false)
  } finally {
    fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('updater: a tampered completed .part (Range 416) is refused, never promoted', async () => {
  const { result, updater, artifactPath, hits } = await runCheck({ shaMode: 'good', preseed: 'bad-part' })
  try {
    assert.strictEqual(result.state, 'error')
    assert.match(result.error, /SHA512 mismatch/)
    assert.strictEqual(result.code, 'E_SHA512_MISMATCH')
    assert.strictEqual(hits(), 1, 'one Range request, answered 416')
    assert.strictEqual(dialogCalls, 0)
    assert.deepStrictEqual(spawnCalls, [])
    assert.strictEqual(updater.pendingArtifactPath, undefined)
    assert.strictEqual(fs.existsSync(artifactPath), false)
    assert.strictEqual(fs.existsSync(artifactPath + '.part'), false, 'tampered .part deleted, not left for resume')
    assert.deepStrictEqual(renames.filter((r) => r.to === artifactPath), [])
  } finally {
    fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('updater: a verified completed .part (Range 416) is promoted once and prompted', async () => {
  const { result, artifactPath, body, hits } = await runCheck({ shaMode: 'good', preseed: 'good-part' })
  try {
    assert.strictEqual(result.state, 'pending')
    assert.strictEqual(hits(), 1)
    assert.deepStrictEqual(fs.readFileSync(artifactPath), body)
    assert.strictEqual(fs.existsSync(artifactPath + '.part'), false)
    assert.strictEqual(renames.filter((r) => r.to === artifactPath).length, 1)
  } finally {
    fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})
