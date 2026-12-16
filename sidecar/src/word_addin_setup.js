"use strict"
/**
 * First-run setup for the local Word add-in (F-25).
 *
 * Word loads the task pane from https://localhost:18001 (see add-in/manifest.xml),
 * so the engine needs a trusted localhost cert and the manifest must be sideloaded
 * into Word's WEF folder. This module generates the cert, registers trust in the
 * per-user OS store (only with explicit consent), and sideloads the manifest.
 *
 * No silent fallback: when the cert is missing/unreadable the caller surfaces a
 * clear "Word add-in not ready" status; HTTP may still serve CLI/desktop.
 */

const fs = require('fs')
const path = require('path')
const os = require('os')
const { execFileSync, spawnSync } = require('child_process')

const CERT_DAYS = 3650
const CERT_SUBJ = '/CN=localhost'
const CERT_SAN = 'subjectAltName=DNS:localhost,IP:127.0.0.1'

function certDir(home = os.homedir()) {
  return path.join(home, '.lexvault', 'certs')
}
function certPaths(home = os.homedir()) {
  const dir = certDir(home)
  return { dir, cert: path.join(dir, 'cert.pem'), key: path.join(dir, 'key.pem') }
}

function setupStatePath(home = os.homedir()) {
  return path.join(home, '.lexvault', 'word-addin-setup.json')
}
function readSetupState(home = os.homedir()) {
  try { return JSON.parse(fs.readFileSync(setupStatePath(home), 'utf8')) } catch { return {} }
}
function writeSetupState(home = os.homedir(), patch = {}) {
  const p = setupStatePath(home)
  fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 })
  const next = { ...readSetupState(home), ...patch, updatedAt: new Date().toISOString() }
  fs.writeFileSync(p, JSON.stringify(next, null, 2))
  return next
}

function fileReadable(p) {
  try { fs.accessSync(p, fs.constants.R_OK); return true } catch { return false }
}

/** Inspect cert/key presence and readability. */
function certStatus(home = os.homedir()) {
  const p = certPaths(home)
  const certExists = fs.existsSync(p.cert)
  const keyExists = fs.existsSync(p.key)
  const certReadable = certExists && fileReadable(p.cert)
  const keyReadable = keyExists && fileReadable(p.key)
  return {
    dir: p.dir,
    certPath: p.cert,
    keyPath: p.key,
    certExists,
    keyExists,
    certReadable,
    keyReadable,
    present: certExists && keyExists,
    readable: certReadable && keyReadable,
  }
}

/** Generate a self-signed localhost cert if absent. Never overwrites existing files. */
/** Find an OpenSSL executable: the passed path/name, else common Git-for-Windows bundled paths on Windows. */
function resolveOpenssl(openssl = 'openssl', env = process.env, platform = process.platform) {
  if (openssl && openssl !== 'openssl') return openssl
  const candidates = [openssl || 'openssl']
  if (platform === 'win32') {
    for (const base of [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs')]) {
      if (base) candidates.push(path.join(base, 'Git', 'usr', 'bin', 'openssl.exe'))
    }
  }
  for (const c of candidates) {
    try {
      const r = spawnSync(c, ['version'], { encoding: 'utf8' })
      if (!r.error && r.status === 0) return c
    } catch { /* try next */ }
  }
  return openssl || 'openssl'
}

function ensureCert({ home = os.homedir(), openssl = 'openssl', env = process.env, platform = process.platform } = {}) {
  openssl = resolveOpenssl(openssl, env, platform)
  const p = certPaths(home)
  const st = certStatus(home)
  if (st.present) {
    return { created: false, ...st }
  }
  // Partial state (one file exists) is unsafe to overwrite silently.
  if (st.certExists || st.keyExists) {
    const err = new Error(`localhost cert is incomplete in ${p.dir} (cert: ${st.certExists ? 'present' : 'missing'}, key: ${st.keyExists ? 'present' : 'missing'}); remove/repair it manually, not overwriting`)
    err.code = 'CERT_INCOMPLETE'
    throw err
  }
  fs.mkdirSync(p.dir, { recursive: true, mode: 0o700 })
  const args = [
    'req', '-x509', '-newkey', 'rsa:2048', '-sha256',
    '-days', String(CERT_DAYS), '-nodes',
    '-keyout', p.key,
    '-out', p.cert,
    '-subj', CERT_SUBJ,
    '-addext', CERT_SAN,
    '-addext', 'basicConstraints=critical,CA:FALSE',
    '-addext', 'keyUsage=digitalSignature,keyEncipherment',
    '-addext', 'extendedKeyUsage=serverAuth',
  ]
  const res = spawnSync(openssl, args, { encoding: 'utf8' })
  if (res.error) {
    const err = new Error(`could not generate localhost cert (openssl not available): ${res.error.message}`)
    err.code = 'OPENSSL_MISSING'
    throw err
  }
  if (res.status !== 0) {
    // Clean up partial output so next run can retry cleanly.
    for (const f of [p.cert, p.key]) { try { if (fs.existsSync(f)) fs.unlinkSync(f) } catch {} }
    const msg = (res.stderr || res.stdout || '').trim().slice(0, 400)
    throw new Error(`could not generate localhost cert: ${msg || `openssl exited ${res.status}`}`)
  }
  // Key must be owner-only.
  try { fs.chmodSync(p.key, 0o600) } catch { /* Windows ACLs differ; best effort */ }
  try { fs.chmodSync(p.cert, 0o644) } catch { /* best effort */ }
  return { created: true, ...certStatus(home) }
}

function macTrustCommand(certPath, home = os.homedir()) {
  const keychain = path.join(home, 'Library', 'Keychains', 'login.keychain-db')
  return { cmd: 'security', args: ['add-trusted-cert', '-d', '-r', 'trustRoot', '-k', keychain, certPath] }
}
function winTrustCommand(certPath) {
  return { cmd: 'certutil', args: ['-user', '-addstore', '-f', 'Root', certPath] }
}

function trustCommand(certPath, platform = process.platform, home = os.homedir()) {
  if (platform === 'darwin') return macTrustCommand(certPath, home)
  if (platform === 'win32') return winTrustCommand(certPath)
  const err = new Error(`automatic cert trust is not supported on ${platform}; trust ${certPath} manually`)
  err.code = 'UNSUPPORTED_PLATFORM'
  throw err
}

/** Register cert in per-user OS trust store. No admin elevation. */
function trustCert({ home = os.homedir(), platform = process.platform, spawn = spawnSync } = {}) {
  const st = certStatus(home)
  if (!st.readable) throw new Error(`localhost cert missing or unreadable at ${st.certPath}`)
  const { cmd, args } = trustCommand(st.certPath, platform, home)
  const res = spawn(cmd, args, { encoding: 'utf8' })
  if (res.error) {
    const err = new Error(`could not register localhost cert trust (${cmd}): ${res.error.message}`)
    err.code = 'TRUST_CMD_FAILED'
    throw err
  }
  if (res.status !== 0) {
    const msg = (res.stderr || res.stdout || '').trim().slice(0, 400)
    const err = new Error(`cert trust was not registered: ${msg || `${cmd} exited ${res.status}`}`)
    err.code = 'TRUST_FAILED'
    throw err
  }
  return { trusted: true, command: cmd, args }
}

function macWefDir(home = os.homedir()) {
  return path.join(home, 'Library', 'Containers', 'com.microsoft.Word', 'Data', 'Documents', 'wef')
}
function winWefDir(env = process.env) {
  const appData = env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
  return path.join(appData, 'Microsoft', 'Word', 'WEF')
}

function sideloadTarget({ home = os.homedir(), platform = process.platform, env = process.env } = {}) {
  if (platform === 'darwin') {
    const dir = macWefDir(home)
    const container = path.join(home, 'Library', 'Containers', 'com.microsoft.Word')
    return { dir, applicable: fs.existsSync(container), reason: fs.existsSync(container) ? null : 'Word container not found (is Word for Mac installed?)' }
  }
  if (platform === 'win32') {
    return { dir: winWefDir(env), applicable: true, reason: null }
  }
  return { dir: null, applicable: false, reason: `unsupported platform: ${platform}` }
}

/** Copy manifest.xml into Word's WEF sideload folder. Idempotent. */
function sideloadManifest({ home = os.homedir(), platform = process.platform, env = process.env, manifestPath } = {}) {
  const src = manifestPath || path.join(__dirname, '..', '..', 'add-in', 'manifest.xml')
  if (!fs.existsSync(src)) throw new Error(`add-in manifest not found: ${src}`)
  const target = sideloadTarget({ home, platform, env })
  if (!target.applicable || !target.dir) {
    return { sideloaded: false, deferred: true, reason: target.reason, src }
  }
  fs.mkdirSync(target.dir, { recursive: true })
  const dest = path.join(target.dir, 'manifest.xml')
  fs.copyFileSync(src, dest)
  return { sideloaded: true, deferred: false, src, dest }
}

/** Word add-in readiness status (no side effects). */
function wordAddinStatus({ home = os.homedir(), platform = process.platform, env = process.env, httpsActive = false } = {}) {
  const cert = certStatus(home)
  const sideload = sideloadTarget({ home, platform, env })
  const manifestSrc = path.join(__dirname, '..', '..', 'add-in', 'manifest.xml')
  const manifestInstalled = !!(sideload.dir && fs.existsSync(path.join(sideload.dir, 'manifest.xml')))
  const ready = cert.readable && httpsActive
  const issues = []
  if (!cert.present) issues.push('localhost HTTPS cert missing (run Word add-in setup)')
  else if (!cert.readable) issues.push('localhost HTTPS cert unreadable')
  if (!httpsActive) issues.push('engine is not serving HTTPS (Word add-in will not load)')
  if (!manifestInstalled) issues.push(sideload.applicable ? 'Word manifest not sideloaded' : (sideload.reason || 'Word manifest not sideloaded'))
  return {
    ready,
    httpsActive,
    cert,
    manifestSource: manifestSrc,
    manifestInstalled,
    sideload,
    issues,
    summary: ready
      ? 'Word add-in ready (HTTPS cert present).'
      : `Word add-in not ready: ${issues.join('; ')}.`,
  }
}

module.exports = {
  CERT_DAYS,
  certDir,
  certPaths,
  certStatus,
  ensureCert,
  resolveOpenssl,
  trustCommand,
  trustCert,
  sideloadTarget,
  sideloadManifest,
  wordAddinStatus,
  setupStatePath,
  readSetupState,
  writeSetupState,
}
