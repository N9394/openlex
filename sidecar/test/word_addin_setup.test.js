"use strict"
/**
 * Word add-in first-run setup (F-25): cert generation, sideload paths,
 * and status surfacing. Offline, temp HOME only.
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync, spawnSync } = require('node:child_process')

const wa = require('../src/word_addin_setup')

function tmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'olx-word-'))
}

test('certStatus reports missing cert in empty HOME', () => {
  const home = tmpHome()
  const st = wa.certStatus(home)
  assert.equal(st.present, false)
  assert.equal(st.readable, false)
  assert.equal(st.certExists, false)
  assert.equal(st.keyExists, false)
  assert.match(st.certPath, /cert\.pem$/)
})

test('ensureCert generates localhost cert+key and never overwrites', (t) => {
  const home = tmpHome()
  // Skip if openssl is not available in this environment.
  const probe = spawnSync('openssl', ['version'], { encoding: 'utf8' })
  if (probe.error || probe.status !== 0) return t.skip('openssl not available')

  const first = wa.ensureCert({ home, openssl: 'openssl' })
  assert.equal(first.created, true)
  assert.equal(first.present, true)
  assert.equal(first.readable, true)
  const cert = fs.readFileSync(first.certPath, 'utf8')
  const key = fs.readFileSync(first.keyPath, 'utf8')
  assert.match(cert, /BEGIN CERTIFICATE/)
  assert.match(key, /BEGIN (RSA )?PRIVATE KEY/)

  // Key must be owner-only on POSIX.
  if (process.platform !== 'win32') {
    const mode = fs.statSync(first.keyPath).mode & 0o777
    assert.equal(mode, 0o600)
  }

  const second = wa.ensureCert({ home, openssl: 'openssl' })
  assert.equal(second.created, false)
  assert.equal(fs.readFileSync(first.certPath, 'utf8'), cert)
  assert.equal(fs.readFileSync(first.keyPath, 'utf8'), key)
})

test('ensureCert refuses partial/incomplete cert state', () => {
  const home = tmpHome()
  const p = wa.certPaths(home)
  fs.mkdirSync(p.dir, { recursive: true })
  fs.writeFileSync(p.cert, 'only cert')
  assert.throws(() => wa.ensureCert({ home }), /incomplete|not overwriting/i)
})

test('sideloadTarget: mac uses Word WEF container path and defers when absent', () => {
  const home = tmpHome()
  const t = wa.sideloadTarget({ home, platform: 'darwin' })
  assert.equal(t.applicable, false)
  assert.equal(t.dir, path.join(home, 'Library', 'Containers', 'com.microsoft.Word', 'Data', 'Documents', 'wef'))
  assert.match(t.reason, /Word container not found/)
})

test('sideloadTarget: mac applies when Word container exists', () => {
  const home = tmpHome()
  fs.mkdirSync(path.join(home, 'Library', 'Containers', 'com.microsoft.Word'), { recursive: true })
  const t = wa.sideloadTarget({ home, platform: 'darwin' })
  assert.equal(t.applicable, true)
})

test('sideloadTarget: windows uses APPDATA WEF path', () => {
  const home = tmpHome()
  const env = { APPDATA: path.join(home, 'AppData', 'Roaming') }
  const t = wa.sideloadTarget({ home, platform: 'win32', env })
  assert.equal(t.applicable, true)
  assert.equal(t.dir, path.join(home, 'AppData', 'Roaming', 'Microsoft', 'Word', 'WEF'))
})

test('sideloadManifest copies manifest when target applicable and is idempotent', () => {
  const home = tmpHome()
  const env = { APPDATA: path.join(home, 'AppData', 'Roaming') }
  const manifestPath = path.join(home, 'manifest.xml')
  fs.writeFileSync(manifestPath, '<OfficeApp>test</OfficeApp>')
  const r1 = wa.sideloadManifest({ home, platform: 'win32', env, manifestPath })
  assert.equal(r1.sideloaded, true)
  assert.equal(fs.readFileSync(r1.dest, 'utf8'), '<OfficeApp>test</OfficeApp>')
  fs.writeFileSync(manifestPath, '<OfficeApp>updated</OfficeApp>')
  const r2 = wa.sideloadManifest({ home, platform: 'win32', env, manifestPath })
  assert.equal(r2.sideloaded, true)
  assert.equal(fs.readFileSync(r2.dest, 'utf8'), '<OfficeApp>updated</OfficeApp>')
})

test('sideloadManifest defers on mac when Word container missing', () => {
  const home = tmpHome()
  const manifestPath = path.join(home, 'manifest.xml')
  fs.writeFileSync(manifestPath, '<OfficeApp/>')
  const r = wa.sideloadManifest({ home, platform: 'darwin', manifestPath })
  assert.equal(r.sideloaded, false)
  assert.equal(r.deferred, true)
})

test('wordAddinStatus surfaces missing cert / not https', () => {
  const home = tmpHome()
  const st = wa.wordAddinStatus({ home, platform: 'win32', env: { APPDATA: path.join(home, 'AppData', 'Roaming') }, httpsActive: false })
  assert.equal(st.ready, false)
  assert.match(st.summary, /Word add-in not ready/)
  assert.ok(st.issues.some((i) => /cert missing/i.test(i)))
  assert.ok(st.issues.some((i) => /not serving HTTPS/i.test(i)))
})

test('wordAddinStatus reports ready when cert readable and https active', (t) => {
  const home = tmpHome()
  const probe = spawnSync('openssl', ['version'], { encoding: 'utf8' })
  if (probe.error || probe.status !== 0) return t.skip('openssl not available')
  wa.ensureCert({ home, openssl: 'openssl' })
  const st = wa.wordAddinStatus({ home, platform: 'linux', httpsActive: true })
  assert.equal(st.ready, true)
  assert.match(st.summary, /ready/i)
})

test('decline/consent state is recorded', () => {
  const home = tmpHome()
  wa.writeSetupState(home, { declined: true })
  const st = wa.readSetupState(home)
  assert.equal(st.declined, true)
  assert.ok(st.updatedAt)
})

test('openlex word status --json surfaces missing-cert status', () => {
  const home = tmpHome()
  const bin = path.join(__dirname, '..', 'bin', 'openlex.js')
  const env = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming') }
  const res = spawnSync(process.execPath, [bin, 'word', 'status', '--json'], { encoding: 'utf8', env })
  assert.equal(res.status, 0, res.stderr || res.stdout)
  const out = JSON.parse(res.stdout)
  assert.equal(out.ready, false)
  assert.ok(out.issues.some((i) => /cert missing/i.test(i)))
})


test('openlex status surfaces missing-cert word add-in state', async () => {
  const home = tmpHome()
  const http = require('node:http')
  const { execFile } = require('node:child_process')
  const server = http.createServer((req, res) => {
    if (req.url === '/api/status') {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({
        version: '0.0.0',
        model: { name: 'test', provider: 'local', local: true, loaded: false },
        wordAddin: { ready: false, issues: ['localhost HTTPS cert missing (run Word add-in setup)'], summary: 'Word add-in not ready: localhost HTTPS cert missing (run Word add-in setup).' },
      }))
      return
    }
    if (req.url === '/health') { res.setHeader('content-type', 'application/json'); res.end('{"ok":true}'); return }
    res.statusCode = 404; res.end('no')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const runDir = path.join(home, '.lexvault', 'run')
  fs.mkdirSync(runDir, { recursive: true })
  fs.writeFileSync(path.join(runDir, 'sidecar.json'), JSON.stringify({ url: `http://127.0.0.1:${port}`, pid: process.pid, version: '0.0.0' }))
  const bin = path.join(__dirname, '..', 'bin', 'openlex.js')
  const env = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming') }
  const { stdout, stderr } = await new Promise((resolve, reject) => {
    execFile(process.execPath, [bin, 'status'], { encoding: 'utf8', env, timeout: 10000 }, (err, stdout, stderr) => {
      if (err) return reject(Object.assign(err, { stdout, stderr }))
      resolve({ stdout, stderr })
    })
  })
  server.close()
  const out = (stdout || '') + (stderr || '')
  assert.match(out, /word\s+NOT READY/)
  assert.match(out, /cert missing/)
  assert.match(out, /openlex word setup/)
})
