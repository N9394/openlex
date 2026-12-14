'use strict'
/**
 * Qdrant port-conflict diagnostics: pure helpers behind supervisor.js's
 * diagnoseQdrant() and main.js's startup-failure dialog.
 *
 * The Windows 0.3.0 failure this exists for: ports 16333/16334 were held
 * by a leftover Qdrant, the new instance died with "Error while starting
 * REST server: … os error 10048", and the dialog showed only WARNING
 * lines plus a reinstall suggestion — which cannot free a port. These
 * helpers (a) surface the real ERROR line, (b) identify the process
 * holding the port, and (c) phrase the fix a user can actually act on.
 *
 * Platform process queries stay in supervisor.js (execFile); everything
 * here is string-in/string-out so the Windows parsers are regression-
 * tested on any host (test/qdrant-ports.test.js).
 */

const path = require('path')

const QDRANT_PORT = 16333
const GRPC_PORT = 16334

const ERROR_RE = /error while starting|os error 10048|address already in use|addresse?s? in use|addrinuse|only one usage of each socket/i

/** The log lines that carry the actual failure (ERROR / address-in-use), deduped, in order. */
function extractErrorLines(lines) {
  const out = []
  for (const raw of lines || []) {
    const line = String(raw || '').trim()
    if (!line) continue
    const isError = /\bERROR\b/.test(line) || ERROR_RE.test(line)
    if (isError && !out.includes(line)) out.push(line)
  }
  return out.slice(-5)
}

/** Do these log lines say the port is already taken? */
function isAddressInUse(lines) {
  const text = Array.isArray(lines) ? lines.join('\n') : String(lines || '')
  return ERROR_RE.test(text)
}

/** `netstat -ano -p TCP` output → pid LISTENING on `port` (Windows). */
function parseNetstatWindows(out, port) {
  for (const line of String(out || '').split(/\r?\n/)) {
    const m = /^\s*TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/.exec(line)
    if (m && Number(m[1]) === Number(port)) return Number(m[2])
  }
  return null
}

/** `ss -ltnp` output → pid listening on `port` (Linux). */
function parseSsLinux(out, port) {
  for (const line of String(out || '').split(/\r?\n/)) {
    const m = new RegExp(`127\\.0\\.0\\.1:${port}\\b[^\\n]*pid=(\\d+)`).exec(line)
      || new RegExp(`:${port}\\b[^\\n]*pid=(\\d+)`).exec(line)
    if (m) return Number(m[1])
  }
  return null
}

/** `lsof -tiTCP:<port> -sTCP:LISTEN` output → first pid (macOS/Linux fallback). */
function parseLsof(out) {
  const m = /^\s*(\d+)\s*$/m.exec(String(out || ''))
  return m ? Number(m[1]) : null
}

/** The supervisor's `Name|ExecutablePath` process query → { name, path } (either may be ''). */
function parseProcessInfo(text) {
  const s = String(text || '').trim()
  if (!s) return { name: '', path: '' }
  const i = s.indexOf('|')
  if (i < 0) return { name: s, path: '' }
  return { name: s.slice(0, i).trim(), path: s.slice(i + 1).trim() }
}

/**
 * Is this process one of ours (a Qdrant or the OpenLex app) rather than an
 * unrelated holder? Executable identity ONLY (name / basename of path):
 * this gates process termination, so arguments must never count — a reused
 * pid running `vim ~/qdrant-notes.txt` is not ours, however it is invoked.
 */
function classifyOwner(owner) {
  if (!owner) return { isOurs: false }
  const base = String(owner.name || (owner.path ? path.basename(String(owner.path)) : '') || '').toLowerCase()
  return { isOurs: /(^|[^a-z])qdrant([^a-z]|$)/.test(base) || /openlex|lexvault/.test(base) }
}

/** "qdrant.exe (PID 4321) — C:\…\qdrant.exe", as much as is known. */
function ownerLabel(owner) {
  if (!owner) return ''
  const name = owner.name || (owner.path ? path.basename(owner.path) : '') || 'unknown program'
  const pid = owner.pid ? ` (PID ${owner.pid})` : ''
  const where = owner.path && owner.path !== name ? ` — ${owner.path}` : ''
  return `${name}${pid}${where}`
}

/**
 * Is this diagnosis a port conflict (so reinstall advice must be suppressed)?
 * Keyed on address-in-use evidence or a held port with a dead child ONLY:
 * a generic ERROR line (storage permission denied, config error, …) is not
 * a port conflict and must keep its own guidance below.
 */
function portConflict(d) {
  if (!d || d.exists === false) return false
  if (d.addressInUse) return true
  return !!(d.portInUse && d.processAlive === false)
}

/**
 * The startup dialog's "What went wrong" bullets for a Qdrant diagnosis.
 * A known port conflict leads with the real ERROR line and names the
 * holder; it never suggests reinstalling (that cannot free a port).
 */
function qdrantFailureReasons(d, { platform = process.platform, binary = d && d.binary } = {}) {
  const reasons = []
  if (!d.exists) {
    reasons.push(`• The Qdrant binary is missing at:\n    ${d.binary}\n  This usually means the install is incomplete. Reinstall from the link below.`)
    return reasons
  }
  const errLines = d.errorLines && d.errorLines.length ? d.errorLines : extractErrorLines(d.logTail || [])
  if (portConflict(d)) {
    const both = !!d.grpcPortInUse
    const ports = both ? `ports ${QDRANT_PORT}/${GRPC_PORT}` : `port ${QDRANT_PORT}`
    const verb = both ? 'are' : 'is'
    const first = errLines[0] ? `\n    ${errLines[0]}` : ''
    reasons.push(`• Qdrant could not start because ${ports} ${verb} already in use:${first || '\n    (another program is already listening there)'}`)
    const owner = d.portOwner
    const killFailed = d.orphanCleanup && d.orphanCleanup.action === 'kill-failed' ? d.orphanCleanup : null
    if (owner && classifyOwner(owner).isOurs) {
      reasons.push(`• Another OpenLex instance is still running: ${ownerLabel(owner)}.\n  Close that OpenLex window (or end it in Task Manager), then relaunch OpenLex.${killFailed ? `\n  OpenLex tried to close its leftover Qdrant automatically (PID ${killFailed.pid}) but could not — please close it manually.` : ''}`)
    } else if (owner && (owner.name || owner.path)) {
      reasons.push(`• ${both ? 'Those ports are' : 'Port 16333 is'} held by ${ownerLabel(owner)}, which is not OpenLex.\n  Close that program, then relaunch OpenLex. (Reinstalling OpenLex will not free the port.)`)
    } else if (owner && owner.pid) {
      reasons.push(`• ${both ? 'Those ports are' : 'Port 16333 is'} held by an unknown program (PID ${owner.pid}) — it could not be identified by name, so OpenLex left it alone.\n  If it is an older OpenLex still running in the background, close it (check the taskbar / Task Manager), then relaunch OpenLex.`)
    } else {
      reasons.push(`• Something else is using ${both ? 'those ports' : 'port 16333'} (the program holding it could not be identified).\n  It is often an older OpenLex still running in the background — close it (check the taskbar / Task Manager), then relaunch OpenLex.`)
    }
    return reasons
  }
  if (d.exit && d.exit.code !== null) {
    reasons.push(`• The Qdrant process started and then exited with code ${d.exit.code}${d.exit.signal ? ` (signal ${d.exit.signal})` : ''}.`)
    if (platform === 'win32' && (d.exit.code === 1 || d.exit.code === 3221225794)) {
      reasons.push(`• On Windows this often means antivirus / SmartScreen quarantined the binary.\n  Add an exception for:\n    ${binary}\n  and the folder ${binary ? path.dirname(binary) : ''}, then relaunch.`)
    }
  } else if (d.portInUse && d.processAlive === true) {
    reasons.push(`• Qdrant is running but didn't answer /healthz in 30 seconds.\n  This usually means your machine is under heavy load. Wait 30 seconds and relaunch.`)
  } else if (!d.storageWritable) {
    reasons.push(`• OpenLex can't write to its data folder:\n    ${d.qdrantData || ''}\n  Error: ${d.storageError}\n  This usually means the folder is on a read-only volume or your user account doesn't have write permission.`)
  } else if (errLines.length) {
    reasons.push(`• Qdrant did not start. The error was:\n${errLines.map((l) => '    ' + l).join('\n')}`)
  } else {
    reasons.push(`• Qdrant did not start. Last log lines:\n${(d.logTail || []).slice(-8).map((l) => '    ' + l).join('\n') || '    (no output captured)'}`)
  }
  return reasons
}

module.exports = {
  QDRANT_PORT,
  GRPC_PORT,
  extractErrorLines,
  isAddressInUse,
  parseNetstatWindows,
  parseSsLinux,
  parseLsof,
  parseProcessInfo,
  classifyOwner,
  ownerLabel,
  portConflict,
  qdrantFailureReasons,
}
