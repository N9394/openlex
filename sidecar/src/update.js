"use strict"
/**
 * Word plugin auto-updater (SPEC §7.3) — mirrors the App's updater.js but
 * the sidecar IS the checker (no Electron): the update poll rides the same
 * license watchdog tick (the plugin's one phone-home), the payload is a
 * code zip (sidecar/src + add-in) instead of a full installer, and
 * "installing" means swapping files and restarting ourselves.
 *
 *   GET /api/app/update/plugin-{mac,win}  (token) → JSON manifest
 *       { version, filename, sha256, size_bytes, notes }
 *   GET /api/app/update/plugin/{filename}  (token) → payload zip
 *
 * Trust: token-authed channel + sha256 of the payload (same chain of
 * custody as the App's updater — "we issued the artifact, the hash is the
 * signature"). When a manifest carries a `signature` (Ed25519 over the
 * canonical payload — see manifestSignaturePayload), it MUST verify
 * against OPENLEX_UPDATE_PUBLIC_KEY_PEM (alias
 * LEXVAULT_UPDATE_PUBLIC_KEY_PEM) or the manifest is refused; an unsigned
 * manifest is still admitted with a warning (transitional: the license
 * server does not sign yet — slice 1 of the registry-signing decision,
 * task df8b116ce6fc).
 */

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const os = require('os')
const { spawn } = require('child_process')
const { execFileSync } = require('child_process')
const { LICENSE_URL, DATA_DIR } = require('./config')
const { loadToken } = require('./license')
const { fetchJson, downloadFile } = require('./downloads')

// Version comes from the payload-shipped marker when present (the updater
// writes it on every apply); falls back to the installer's package.json so
// fresh installs report their build version. This keeps check() honest after
// updates: without it, package.json never changes and the updater offers the
// same version forever (re-apply loop).
const VERSION_MARKER = path.join(__dirname, '.version')
const PLUGIN_VERSION = (() => {
  try {
    if (fs.existsSync(VERSION_MARKER)) {
      const v = fs.readFileSync(VERSION_MARKER, 'utf8').trim()
      if (v) return v
    }
  } catch {}
  return require(path.join(__dirname, '..', 'package.json')).version
})()
const UPDATES_DIR = path.join(DATA_DIR, 'updates')
fs.mkdirSync(UPDATES_DIR, { recursive: true })

function safeJoin(base, name) {
  const raw = String(name ?? '')
  const baseName = path.basename(raw)
  if (!raw || !baseName || baseName === '.' || baseName === '..' || baseName !== raw || raw.includes('\0') || raw.includes('/') || raw.includes('\\')) {
    throw new Error(`unsafe filename: ${JSON.stringify(raw)}`)
  }
  const dest = path.resolve(base, baseName)
  const root = path.resolve(base) + path.sep
  if (!dest.startsWith(root)) throw new Error(`unsafe filename escapes directory: ${JSON.stringify(raw)}`)
  return dest
}

function licenseBase() {
  // Honor a runtime LEXVAULT_LICENSE_URL change over the load-time
  // config capture (tests swap the update server via env; production
  // env does not change after boot).
  const url = process.env.LEXVAULT_LICENSE_URL || LICENSE_URL
  if (!url) throw new Error('community build: no update server configured')
  const u = new URL(url)
  return `${u.protocol}//${u.host}`
}

function platformKey() {
  if (process.platform === 'win32') return 'win'
  if (process.platform === 'darwin') return 'mac'
  return 'linux' // unsupported for the plugin — manifest lookup will 400
}

function compareVersion(a, b) {
  const pa = String(a).split('.').map((n) => parseInt(n, 10) || 0)
  const pb = String(b).split('.').map((n) => parseInt(n, 10) || 0)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0, y = pb[i] || 0
    if (x !== y) return x - y
  }
  return 0
}

/**
 * Canonical bytes a server signer must sign for an update manifest:
 * a versioned prefix plus stable JSON (keys filename, sha256, size_bytes,
 * version — missing fields as null, in that order). Pinned by
 * sidecar/test/update_manifest_sig.test.js; changing this breaks every
 * issued signature, deliberately.
 */
function manifestSignaturePayload(manifest) {
  return (
    'openlex-update-manifest-v1\n' +
    JSON.stringify({
      filename: manifest?.filename ?? null,
      sha256: manifest?.sha256 ?? null,
      size_bytes: manifest?.size_bytes ?? null,
      version: manifest?.version ?? null,
    })
  )
}

/** Configured update-manifest public key (PEM), or null when unset. LEXVAULT_* wins over OPENLEX_* (config.js convention). Read per call: env is launch-time in production, per-case in tests. */
function manifestPublicKeyPem() {
  return process.env.LEXVAULT_UPDATE_PUBLIC_KEY_PEM || process.env.OPENLEX_UPDATE_PUBLIC_KEY_PEM || null
}

/**
 * Classify a manifest's signature: 'absent' (no signature field),
 * 'valid' / 'invalid' (Ed25519 check against the configured key), or
 * 'unverifiable' (signed, but no key configured).
 */
function verifyManifestSignature(manifest) {
  if (!manifest) return 'invalid'
  if (!manifest.signature) return 'absent'
  const pem = manifestPublicKeyPem()
  if (!pem) return 'unverifiable'
  let key
  try {
    key = crypto.createPublicKey(pem)
  } catch {
    return 'unverifiable' // key configured but unusable — operability, still refused
  }
  try {
    const ok = crypto.verify(
      null,
      Buffer.from(manifestSignaturePayload(manifest), 'utf8'),
      key,
      Buffer.from(String(manifest.signature), 'base64'),
    )
    return ok ? 'valid' : 'invalid'
  } catch {
    return 'invalid'
  }
}

/**
 * Gate a fetched manifest before anything trusts its version/filename/
 * sha256. Returns the classification; throws on invalid/unverifiable.
 */
function assertManifestTrusted(manifest) {
  const verdict = verifyManifestSignature(manifest)
  if (verdict === 'valid') return verdict
  if (verdict === 'absent') {
    // Transitional (slice 1): the server does not sign yet, so unsigned
    // manifests still proceed. Gating follow-up before server-signing
    // rollout: absent/empty signature must throw (at minimum when a key
    // is configured) — until then an attacker stripping `signature`
    // bypasses this check, and no signature-protection claim is licensed.
    console.warn('[updater] update manifest is unsigned — proceeding on token channel + sha256 only (transitional; server not signing yet)')
    return verdict
  }
  if (verdict === 'unverifiable') {
    throw new Error('update manifest is signed but no public key is configured or the configured key is invalid (OPENLEX_UPDATE_PUBLIC_KEY_PEM) — refusing to trust it')
  }
  throw new Error('update manifest signature did NOT verify — refusing to trust it')
}

function streamSha256(p) {
  return new Promise((resolve, reject) => {
    const hash = require('crypto').createHash('sha256')
    const s = fs.createReadStream(p)
    s.on('data', (d) => hash.update(d))
    s.on('end', () => resolve(hash.digest('hex')))
    s.on('error', reject)
  })
}


/** Fail-closed: a payload manifest without a valid sha256 must not be trusted. */
function requireManifestSha256(manifest) {
  const sha = manifest && manifest.sha256
  if (typeof sha !== 'string' || !/^[0-9a-fA-F]{64}$/.test(sha)) {
    throw new Error('manifest has no valid sha256 — refusing to trust payload')
  }
  return sha
}

/** Fail-closed: payload filename must be a safe basename .zip (no traversal). */
function requireSafePayloadFilename(name) {
  if (typeof name !== 'string' || !name || name !== path.basename(name) || /[\\/]/.test(name) || !/\.zip$/.test(name)) {
    throw new Error('manifest has no valid payload filename — refusing to trust payload')
  }
  return name
}

/** Fail-closed: only a strictly newer version may be downloaded/applied. */
function requireNewerVersion(remote, current) {
  if (!remote || !current || compareVersion(remote, current) <= 0) {
    throw new Error(`refusing non-newer update version ${remote} (current ${current})`)
  }
  return remote
}

/** Fail-closed: an archive entry must resolve inside destDir. */
function requireSafeExtractionEntry(entry, destDir) {
  const e = String(entry || '')
  if (!e || path.isAbsolute(e) || /^[a-zA-Z]:[\\/]/.test(e)) throw new Error(`unsafe extraction entry: ${entry}`)
  const dest = path.resolve(destDir)
  const target = path.resolve(dest, e)
  if (target !== dest && !target.startsWith(dest + path.sep)) throw new Error(`extraction entry escapes destination: ${entry}`)
  return target
}

/**
 * Fail-closed: refuse link/special entries in a verbose tar listing, and
 * refuse any listing line that is not in the expected shape at all.
 * Both GNU tar and bsdtar print a 10-char mode string first (`-rw-…`,
 * `drwxr-xr-x`, `lrwx…` for symlinks, `hrw-…` for hardlinks; measured on
 * GNU tar 1.35 and bsdtar 3.7.2, including bsdtar zip listings whose
 * entries without unix modes synthesise `-rw-------`); a lexical name
 * check cannot see that `sidecar/src` is a symlink to outside the
 * staging dir, so any entry whose type char is not a regular file or
 * directory is refused before extraction. A line that does not match
 * the mode-string shape (unknown type char, malformed permissions, no
 * whitespace-delimited rest) is refused too: an unrecognized listing
 * format must never silently pass a link entry (PR #218 review note).
 * An optional single ACL-marker char (+@/.) after the mode string is
 * tolerated — it sits after the fixed 10 chars and cannot mask the
 * type char. One more trap: bsdtar lists a hardlink whose header
 * carries a size as a regular file (`-rw-r--r-- … name link to
 * target`, measured on libarchive 3.7.2) while GNU tar prints `h…`
 * for the same entry — so the ` link to ` suffix both tools append
 * for hardlinks is refused whatever the type char says. (A payload
 * filename literally containing ` link to ` would false-refuse;
 * fail-closed, and our payload names never contain it.)
 */
const TAR_MODE_SHAPE = /^([bcdhlps?-])([r-][w-][xSs-])([r-][w-][xSs-])([r-][w-][xTt-])[+@.]?\s+\S/
const TAR_HARDLINK_SUFFIX = /\slink to\s/
function requireNoLinkTarEntries(verboseListing) {
  const lines = String(verboseListing || '').split(/\r?\n/)
  // A trailing newline terminates the last line; it is not a blank line.
  if (lines[lines.length - 1] === '') lines.pop()
  if (lines.length === 0) throw new Error('unsafe extraction entry (empty tar listing): refusing to extract')
  for (const line of lines) {
    const m = TAR_MODE_SHAPE.exec(line)
    if (!m) throw new Error(`unsafe extraction entry (unrecognized tar listing line): ${line.trim().slice(0, 120)}`)
    if (TAR_HARDLINK_SUFFIX.test(line) || (m[1] !== '-' && m[1] !== 'd')) throw new Error(`unsafe extraction entry (link or special file): ${line.trim().slice(0, 120)}`)
  }
}

/** Extract a zip with bsdtar (ships with macOS and Windows 10+). */
async function extractZip(zipPath, destDir) {
  // Windows: the system's bsdtar by full path. A GNU tar from Git for Windows
  // earlier on PATH cannot read zip files and takes "C:" for a remote host.
  const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : '/usr/bin/tar'
  fs.mkdirSync(destDir, { recursive: true })
  // Fail-closed: list first and refuse any entry that escapes destDir (zip-slip).
  let listing = ''
  try { listing = execFileSync(tar, ['-tf', zipPath], { encoding: 'utf8', stdio: 'pipe' }) } catch (e) { throw new Error(`cannot list update payload: ${e.message}`) }
  for (const entry of listing.split(/\r?\n/).filter(Boolean)) requireSafeExtractionEntry(entry, destDir)
  // A lexically-safe name can still be a symlink pointing outside destDir;
  // refuse link/special entries from the verbose listing before extracting.
  let verbose = ''
  try { verbose = execFileSync(tar, ['-tvf', zipPath], { encoding: 'utf8', stdio: 'pipe' }) } catch (e) { throw new Error(`cannot list update payload (verbose): ${e.message}`) }
  requireNoLinkTarEntries(verbose)
  execFileSync(tar, ['-xf', zipPath, '-C', destDir], { stdio: 'pipe' })
}

const UPDATE_TMP_PREFIXES = ['openlex-update-', 'openlex-rollback-']
const UPDATE_TMP_MAX_AGE_MS = 24 * 3600 * 1000 // sweep stale leftovers older than 24h

function sweepStaleUpdateTemps(now = Date.now()) {
  let dir
  try { dir = os.tmpdir() } catch { return [] }
  let names
  try { names = fs.readdirSync(dir) } catch { return [] }
  const removed = []
  for (const name of names) {
    if (!UPDATE_TMP_PREFIXES.some((p) => name.startsWith(p))) continue
    const full = path.join(dir, name)
    try {
      const st = fs.statSync(full)
      if (!st.isDirectory()) continue
      const age = now - (st.mtimeMs || 0)
      if (age < UPDATE_TMP_MAX_AGE_MS) continue
      fs.rmSync(full, { recursive: true, force: true })
      removed.push(name)
    } catch { /* best-effort sweep */ }
  }
  return removed
}

/**
 * Apply a downloaded payload: swap sidecar/src + add-in in place. The
 * payload zip contains top-level dirs `sidecar/` and `add-in/` mirroring
 * the install layout. Restart happens after swap via spawn + process.exit.
 */
async function applyUpdate(artifactPath, onEvent) {
  const installRoot = path.resolve(__dirname, '..', '..')
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-update-'))
  let backup = null
  try {
    onEvent?.({ kind: 'extracting' })
    await extractZip(artifactPath, stage)

    const newSidecar = path.join(stage, 'sidecar', 'src')
    const newAddin = path.join(stage, 'add-in')
    const hasSidecar = fs.existsSync(newSidecar)
    const hasAddin = fs.existsSync(newAddin)
    if (!hasSidecar && !hasAddin) throw new Error('payload zip has no sidecar/ or add-in/ — refusing to apply')

    // Backup current code (rollback on failure).
    backup = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-rollback-'))
    const backupSidecar = path.join(backup, 'sidecar-src')
    const backupAddin = path.join(backup, 'add-in')
    if (hasSidecar) {
      fs.cpSync(path.join(installRoot, 'sidecar', 'src'), backupSidecar, { recursive: true })
    }
    if (hasAddin) {
      fs.cpSync(path.join(installRoot, 'add-in'), backupAddin, { recursive: true })
    }

    try {
      onEvent?.({ kind: 'applying' })
      if (hasSidecar) {
        fs.rmSync(path.join(installRoot, 'sidecar', 'src'), { recursive: true, force: true })
        fs.cpSync(newSidecar, path.join(installRoot, 'sidecar', 'src'), { recursive: true })
      }
      if (hasAddin) {
        fs.rmSync(path.join(installRoot, 'add-in'), { recursive: true, force: true })
        fs.cpSync(newAddin, path.join(installRoot, 'add-in'), { recursive: true })
      }
    } catch (err) {
      // Roll back.
      if (hasSidecar && fs.existsSync(backupSidecar)) {
        fs.rmSync(path.join(installRoot, 'sidecar', 'src'), { recursive: true, force: true })
        fs.cpSync(backupSidecar, path.join(installRoot, 'sidecar', 'src'), { recursive: true })
      }
      if (hasAddin && fs.existsSync(backupAddin)) {
        fs.rmSync(path.join(installRoot, 'add-in'), { recursive: true, force: true })
        fs.cpSync(backupAddin, path.join(installRoot, 'add-in'), { recursive: true })
      }
      throw err
    }

    onEvent?.({ kind: 'applied', version: this?.pendingVersion })
    try {
      const marker = path.join(installRoot, 'sidecar', 'src', '.version')
      fs.writeFileSync(marker, String(this?.pendingVersion || '').trim() || PLUGIN_VERSION)
    } catch {} // marker is best-effort — package.json fallback still exists
    return backup
  } finally {
    try { fs.rmSync(stage, { recursive: true, force: true }) } catch {}
    // Backup is only needed for in-process rollback (already done on failure).
    // Remove it to avoid unbounded tmpdir leaks; stale pre-fix dirs are swept below.
    try { if (backup) fs.rmSync(backup, { recursive: true, force: true }) } catch {}
    sweepStaleUpdateTemps()
  }
}

class Updater {
  constructor({ onEvent }) {
    this.onEvent = onEvent || (() => {})
    sweepStaleUpdateTemps()
    this.state = { status: 'idle', current: PLUGIN_VERSION, available: null, error: null }
    this.checking = false
    this.applying = false
    this.pendingArtifactPath = null
    this.pendingVersion = null
    this.pendingSha256 = null
  }

  emit(payload) {
    try { this.onEvent(payload) } catch {}
  }

  getState() {
    return { ...this.state, artifactPath: this.pendingArtifactPath }
  }

  /**
   * Check for an update. Called on the same tick as the license watchdog.
   * Returns { status: 'up-to-date' | 'available' | 'no-token' | 'error' }.
   */
  async check({ silent = true } = {}) {
    if (this.checking) return { status: 'busy' }
    this.checking = true
    try {
      const token = loadToken()
      if (!token) {
        this.state = { ...this.state, status: 'idle', error: null }
        return { status: 'no-token' }
      }
      const platform = platformKey()
      const manifest = await fetchJson(`${licenseBase()}/api/app/update/plugin-${platform}`, token)
      assertManifestTrusted(manifest)
      const remote = manifest.version
      if (!remote) throw new Error('plugin update manifest missing version')
      if (compareVersion(remote, PLUGIN_VERSION) <= 0) {
        this.state = { status: 'up-to-date', current: PLUGIN_VERSION, available: null, error: null }
        return { status: 'up-to-date', current: PLUGIN_VERSION, remote }
      }

      this.state = { status: 'available', current: PLUGIN_VERSION, available: remote, error: null }
      this.emit({ kind: 'available', current: PLUGIN_VERSION, remote, notes: manifest.notes })
      console.log(`[updater] update available: ${PLUGIN_VERSION} → ${remote}`)
      return { status: 'available', current: PLUGIN_VERSION, remote }
    } catch (err) {
      this.state = { ...this.state, status: 'error', error: err.message }
      console.warn(`[updater] check failed: ${err.message}`)
      if (!silent) throw err
      return { status: 'error', error: err.message }
    } finally {
      this.checking = false
    }
  }

  /**
   * Download + verify the available update. Returns artifact path.
   * Reuses downloads.downloadFile (resume via Range, sha256 gate, rename).
   */
   async download() {
     if (this.applying) throw new Error('update already in progress')
     const token = loadToken()
     if (!token) throw new Error('no token — cannot download update')
    const manifest = await fetchJson(`${licenseBase()}/api/app/update/plugin-${platformKey()}`, token)
    assertManifestTrusted(manifest)
    const expectedSha256 = requireManifestSha256(manifest)
    const artifactName = requireSafePayloadFilename(manifest.filename)
    requireNewerVersion(manifest.version, PLUGIN_VERSION)

    const artifactPath = safeJoin(UPDATES_DIR, artifactName)
    const safeArtifactName = path.basename(String(artifactName))
    // Sweep old payloads so the updates dir doesn't grow unbounded.
    for (const f of fs.readdirSync(UPDATES_DIR)) {
      if (f === safeArtifactName || f === safeArtifactName + '.partial') continue
      if (f.endsWith('.zip')) { try { fs.unlinkSync(safeJoin(UPDATES_DIR, f)) } catch {} }
    }

    if (fs.existsSync(artifactPath)) {
      // Already downloaded — verify; redownload on mismatch.
      const actual = await streamSha256(artifactPath)
      if (actual.toLowerCase() === expectedSha256.toLowerCase()) {
        this.pendingArtifactPath = artifactPath
        this.pendingVersion = manifest.version
        this.pendingSha256 = expectedSha256
        return artifactPath
      }
      fs.rmSync(artifactPath, { force: true })
    }

    const { downloadFile } = require('./downloads')
    let lastPct = -1
    await downloadFile(`${licenseBase()}/api/app/update/plugin/${encodeURIComponent(safeArtifactName)}`, artifactPath, {
      token,
      expectedSha256: expectedSha256,
      requireSha256: true,
      onProgress: (e) => {
        const pct = e.pct
        if (pct !== lastPct) { lastPct = pct; this.emit({ kind: 'downloading', pct, received: e.received, total: e.total }) }
      },
    })

    this.pendingArtifactPath = artifactPath
    this.pendingVersion = manifest.version
    this.pendingSha256 = expectedSha256
    return artifactPath
  }

  /**
   * Apply the downloaded update and restart the sidecar. Returns the
   * rollback dir so the caller can keep or clean it.
   */
  async apply() {
    if (this.applying) throw new Error('update already in progress')
    if (!this.pendingArtifactPath) throw new Error('no downloaded update to apply')
    // TOCTOU re-check at apply time: download() validated the pending
    // version, but apply is a separate request — a stale or tampered
    // pendingVersion must not swap in a downgrade/equal payload.
    requireNewerVersion(this.pendingVersion, PLUGIN_VERSION)
    // TOCTOU re-hash: download() verified the payload sha256, but the file
    // could have been swapped between download and apply. Only download()
    // sets pendingArtifactPath in production and it always records the
    // hash, so a missing recorded hash means apply() was handed an
    // unverified artifact — refuse rather than skip the re-check.
    if (!this.pendingSha256) throw new Error('no recorded sha256 for pending update artifact — refusing to apply')
    // Set the gate before the first await: check-and-set must be atomic
    // or a concurrent apply()/download() interleaves past it.
    this.applying = true
    try {
      let actual
      try {
        actual = await streamSha256(this.pendingArtifactPath)
      } catch (e) {
        throw new Error(`sha256 re-check failed for pending update artifact — refusing to apply (${e.message})`)
      }
      if (actual.toLowerCase() !== String(this.pendingSha256).toLowerCase()) {
        throw new Error(`sha256 mismatch for pending update artifact — refusing to apply (expected ${this.pendingSha256}, got ${actual})`)
      }
      // applyUpdate is a module-level function reading this.pendingVersion —
      // bind the Updater instance (dropping the bind broke the marker write).
      const backup = await applyUpdate.bind(this)(this.pendingArtifactPath, this.emit)
      this.state = { status: 'applied', current: this.pendingVersion, available: null, error: null }
      this.emit({ kind: 'applied', version: this.pendingVersion })
      return backup
    } finally {
      this.applying = false
    }
  }

  /** Restart the sidecar process (re-exec same script). */
  restart() {
    const args = process.argv.slice(1)
    // On macOS the sidecar runs as a `launchctl submit` job (started by the
    // Word watchdog); launchd restarts such jobs when the process exits.
    // Remove the job first so OUR detached child is the only survivor —
    // otherwise launchd spawns a duplicate that races it for :18001.
    if (process.platform === 'darwin') {
      try { execFileSync('/bin/launchctl', ['remove', 'com.lexvault.word-sidecar-runner'], { stdio: 'ignore' }) } catch { /* not a submit job */ }
    }
    const installRoot = path.resolve(__dirname, '..', '..')
    if (process.platform === 'win32') {
      // Windows: restart through start-sidecar.vbs — it sets the cwd and
      // wraps node in a retry loop (crash at login/update → auto-restart),
      // and it's detached so the updater's exit can't take it down. A bare
      // detached spawn (stdio 'ignore') left the sidecar dead after the
      // 0.1.44 self-update on the box (2026-08-16) with zero diagnostics.
      const vbs = path.join(installRoot, 'start-sidecar.vbs')
      if (fs.existsSync(vbs)) {
        const w = spawn('wscript.exe', [vbs], { detached: true, stdio: 'ignore' })
        w.unref()
        setTimeout(() => process.exit(0), 1500)
        return
      }
    }
    // Fallback (non-Windows / missing VBS): detached re-exec with the child's
    // output captured to a log on Windows so a crash is never silent again.
    const stdio = process.platform === 'win32'
      ? ['ignore', fs.openSync(path.join(installRoot, 'sidecar-restart.log'), 'a'), fs.openSync(path.join(installRoot, 'sidecar-restart.log'), 'a')]
      : 'ignore'
    const child = spawn(process.execPath, args, {
      detached: true,
      stdio,
      env: { ...process.env, LEXVAULT_UPDATED: '1' },
    })
    child.unref()
    // Give the child time to bind :18001 before we release it; exiting
    // immediately races the child's listen() (EADDRINUSE → dead sidecar).
    setTimeout(() => process.exit(0), 1500)
  }
}

module.exports = { Updater, applyUpdate, PLUGIN_VERSION, streamSha256, extractZip, safeJoin, manifestSignaturePayload, manifestPublicKeyPem, verifyManifestSignature, assertManifestTrusted, requireManifestSha256, requireSafePayloadFilename, requireNewerVersion, requireSafeExtractionEntry, requireNoLinkTarEntries, sweepStaleUpdateTemps }
