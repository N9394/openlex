"use strict"
/**
 * Tamper-evidence for OpenLex's local logs (the audit log and the
 * per-matter activity logs): every line carries `prev` (the fingerprint of
 * the line before it) and `h` (the SHA-256 of the line as written, without
 * its `h`). Changing, removing or moving a line breaks the chain, and
 * verify() names the first line where it breaks.
 *
 * This DETECTS changes; it cannot PREVENT them. The logs are ordinary files
 * on this computer, and someone with access to them could rewrite the whole
 * chain. What it gives a lawyer: an export carries the chain's fingerprint,
 * so a later copy can be compared with it, and any edit made with a text
 * editor or a script that does not recompute every later fingerprint shows
 * up at once. (A periodic signed "seal" — the fingerprint signed with a key
 * or sent to a timestamping service — could be added later.)
 *
 * Line format (one JSON object per line):
 *   {"ts":"…", …the entry…, "prev":"<h of the line before>|null", "h":"<sha256>"}
 *   h = sha256 of the exact line text up to `"prev":…` with the closing brace,
 *       i.e. the line without its `,"h":"…"` part.
 *
 * Chain start markers (`"chain":"start"`), each also a chained line:
 *   why "sealed"    lines written before tamper-evidence existed (or by an
 *                   older version) are sealed once: `earlier` = { lines, sha256 }
 *                   of the unchained lines just above the marker.
 *   why "retention" only as the first line: older lines were removed under the
 *                   retention setting; `removed` = { count, from, to } and
 *                   `continues` = the fingerprint the next line links to.
 *
 * Writing stays fast: the last fingerprint of each file is kept in memory
 * (with the file size, so a write by another process is noticed) and is
 * recovered from the end of the file when the engine starts. One append at a
 * time is guaranteed across processes by a short pid-owned lock file next to
 * the chain (see LOCK_TIMEOUT_MS): two writers share a data directory in real
 * installs (the stdio MCP server and the sidecar, or two sidecars on
 * different ports).
 */

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

// One append holds the lock for ~0.1 ms (measured). The timeout is a retry
// deadline, never a steal threshold: a live holder is never overridden, so
// giving up after 5 s only costs a loud error, not a forked chain. 5 s is
// ~5 orders of magnitude above a normal hold and short enough not to hang a
// request; a SIGSTOPped holder is recovered by killing it, not by stealing.
const LOCK_TIMEOUT_MS = 5000
const LOCK_RETRY_MS = 10
const OWN_START = processStart(process.pid)
let lockSeq = 0

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex')
const H_TAIL = /,"h":"([0-9a-f]{64})"\}$/
const TAIL_BYTES = 256 * 1024

/** file → { h: last fingerprint, size: bytes we know of } */
const heads = new Map()

/** A raw line → { raw, e (parsed or null), h (if chained), body (what h covers) }. */
function parseLine(raw) {
  let e = null
  try { e = JSON.parse(raw) } catch { /* unreadable */ }
  const m = H_TAIL.exec(raw)
  if (!e || typeof e !== 'object' || !m || e.h !== m[1]) return { raw, e, h: null }
  return { raw, e, h: m[1], body: `${raw.slice(0, m.index)}}` }
}

function readLines(file) {
  let text = ''
  try { text = fs.readFileSync(file, 'utf8') } catch { return [] }
  const lines = text.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

/** The JSON text of a chained line (h appended to the body). */
function chained(entry, prev) {
  const { prev: _p, h: _h, ...clean } = entry || {}
  const body = JSON.stringify({ ...clean, prev: prev ?? null })
  const h = sha(body)
  return { line: `${body.slice(0, -1)},"h":"${h}"}`, h }
}

/**
 * Where a file's chain stands: its last fingerprint. Unchained lines at
 * the end (older lines, an older version's writes) are sealed first.
 */
function recover(file) {
  let size = 0
  try { size = fs.statSync(file).size } catch { return { h: null, size: 0 } }
  if (!size) return { h: null, size: 0 }
  // Read the tail; widen to the whole file when no chained line is in it.
  let text
  const fd = fs.openSync(file, 'r')
  try {
    const len = Math.min(size, TAIL_BYTES)
    const buf = Buffer.alloc(len)
    fs.readSync(fd, buf, 0, len, size - len)
    text = buf.toString('utf8')
  } finally { fs.closeSync(fd) }
  let lines = text.split('\n')
  const endsWithNewline = lines[lines.length - 1] === ''
  if (endsWithNewline) lines.pop()
  if (size > TAIL_BYTES) lines = lines.slice(1) // the first one may be cut
  let i = lines.length - 1
  while (i >= 0 && !parseLine(lines[i]).h) i--
  if (i < 0 && size > TAIL_BYTES) {
    lines = readLines(file)
    i = lines.length - 1
    while (i >= 0 && !parseLine(lines[i]).h) i--
  }
  // If the file contains any unparseable JSON line, it is corrupt. Sealing or
  // appending would make the chain silently unverifiable. Keep a backup and
  // throw so callers do not write over corruption.
  // Only scan when we have the full file; a tail-only read may start with a
  // partial first line that is legitimately unparseable.
  const tailOnly = size > TAIL_BYTES && i >= 0
  if (!tailOnly) {
    const bad = lines.findIndex((l) => { try { JSON.parse(l); return false } catch { return true } })
    if (bad >= 0) {
      const ts = new Date().toISOString().replace(/[:.]/g, '-')
      const backup = `${file}.corrupt-${ts}`
      try { fs.copyFileSync(file, backup) } catch { /* best effort */ }
      const e = new Error(`chain store is corrupt: ${path.basename(file)} (unparseable line at ${bad + 1} of ${lines.length})`)
      e.code = 'CHAIN_CORRUPT'
      throw e
    }
  }
  // If chained content exists, refuse to append to a broken chain.
  if (i >= 0) {
    const v = verify(file)
    if (!v.ok) {
      const ts = new Date().toISOString().replace(/[:.]/g, '-')
      const backup = `${file}.corrupt-${ts}`
      try { fs.copyFileSync(file, backup) } catch { /* best effort */ }
      const e = new Error(`chain store is corrupt: ${path.basename(file)} (${v.broken ? v.broken.why : 'verify failed'})`)
      e.code = 'CHAIN_CORRUPT'
      throw e
    }
  }
  const lastH = i >= 0 ? parseLine(lines[i]).h : null
  const trailing = lines.slice(i + 1)
  if (!trailing.length) return { h: lastH, size }
  // Seal the unchained lines at the end once (legacy pre-chain entries).
  const marker = chained({ ts: new Date().toISOString(), chain: 'start', why: 'sealed', earlier: { lines: trailing.length, sha256: sha(trailing.join('\n')) } }, lastH)
  const out = `${endsWithNewline ? '' : '\n'}${marker.line}\n`
  fs.appendFileSync(file, out, { mode: 0o600, flag: 'a' })
  return { h: marker.h, size: size + Buffer.byteLength(out) }
}

// ── cross-process lock around one append ─────────────────────────────────
// Two processes share a data directory (the stdio MCP server and the sidecar,
// or two sidecars on different ports; see the process-topology census), and
// the head-read + append is not atomic. The lock is an O_EXCL-style file next
// to the chain: written to a private temp name first and hard-linked into
// place, so a lock that exists always carries an owner.
//
// Ownership is pid + process start time + a random token. A waiter steals only
// when the pid is dead (or the pid was reused, proven by a different start
// time); it never uses the file's age. Release checks the token, so a process
// whose lock was stolen cannot unlink the new holder's lock.

/** Synchronous sleep without a dependency (Atomics.wait on a throwaway buffer). */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** Kernel start time of a pid (Linux /proc), or null where it cannot be read. */
function processStart(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    return fields[19] || null // field 22 overall (state is field 3)
  } catch { return null }
}

/** Is the lock owner still the same live process? */
function ownerAlive(pid, start) {
  try { process.kill(pid, 0) } catch (e) { if (e.code === 'ESRCH') return false }
  if (start != null) { const now = processStart(pid); if (now != null && now !== start) return false }
  return true
}

function readLock(lock) {
  try {
    const o = JSON.parse(fs.readFileSync(lock, 'utf8'))
    return o && Number.isInteger(o.pid) && typeof o.token === 'string' ? o : null
  } catch { return null }
}

/** Create the lock with its owner written; false when someone else holds it. */
function tryCreateLock(lock, token) {
  const tmp = `${lock}.${process.pid}.${token}.tmp`
  const body = JSON.stringify({ pid: process.pid, start: OWN_START, token, at: Date.now() })
  fs.writeFileSync(tmp, body, { mode: 0o600 })
  try {
    fs.linkSync(tmp, lock)
    return true
  } catch (e) {
    if (e.code === 'EEXIST') return false
    throw e
  } finally {
    try { fs.unlinkSync(tmp) } catch { /* already gone */ }
  }
}

/**
 * Remove a lock whose owner is dead. The rename is the one atomic claim: only
 * one waiter can move that file. The moved content is checked against what was
 * judged stale; if a fresh holder slipped in, it is linked back (when the name
 * is free) instead of being deleted.
 */
function stealLock(lock, stale) {
  const grave = `${lock}.stale.${process.pid}.${crypto.randomBytes(4).toString('hex')}`
  try { fs.renameSync(lock, grave) } catch (e) { if (e.code === 'ENOENT') return; throw e }
  let moved = null
  try { moved = JSON.parse(fs.readFileSync(grave, 'utf8')) } catch { /* unreadable */ }
  if (!moved || moved.token !== stale.token) {
    try { fs.linkSync(grave, lock) } catch { /* a third lock exists; its owner keeps it */ }
  }
  try { fs.unlinkSync(grave) } catch { /* already gone */ }
}

/** Take the append lock for `file`; throws (never falls back) on timeout. */
function acquireLock(file, timeoutMs = LOCK_TIMEOUT_MS) {
  const lock = `${file}.lock`
  fs.mkdirSync(path.dirname(lock), { recursive: true })
  const token = `${process.pid}-${Date.now().toString(36)}-${++lockSeq}`
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (tryCreateLock(lock, token)) return { lock, token }
    const owner = readLock(lock)
    if (owner && !ownerAlive(owner.pid, owner.start)) { stealLock(lock, owner); continue }
    if (Date.now() >= deadline) {
      const who = owner ? `pid ${owner.pid} (still alive)` : 'an unreadable lock (a crashed older writer?)'
      throw new Error(`chain lock timeout after ${timeoutMs} ms: ${lock} is held by ${who}. If no OpenLex process is running, delete that lock file and retry.`)
    }
    sleepSync(LOCK_RETRY_MS)
  }
}

/** Release only our own lock (token check), never a successor's. */
function releaseLock({ lock, token }) {
  const owner = readLock(lock)
  if (!owner || owner.token !== token) return
  try { fs.unlinkSync(lock) } catch { /* already gone */ }
}

/**
 * Run fn while holding the append lock for `file`.
 * @template T
 * @param {string} file
 * @param {() => T} fn
 * @param {{ timeoutMs?: number }} [opts]
 * @returns {T}
 */
function withLock(file, fn, opts = {}) {
  const held = acquireLock(file, opts.timeoutMs)
  try { return fn() } finally { releaseLock(held) }
}

/** Append one entry to a chained JSONL file (one writer at a time). */
function append(file, entry) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  return withLock(file, () => {
    let size = 0
    try { size = fs.statSync(file).size } catch { /* new file */ }
    let st = heads.get(file)
    if (!st || st.size !== size) st = recover(file)
    const { line, h } = chained(entry, st.h)
    const text = `${line}\n`
    fs.appendFileSync(file, text, { mode: 0o600, flag: 'a' })
    heads.set(file, { h, size: st.size + Buffer.byteLength(text) })
    return h
  })
}

/** Seal a file now (startup): unchained lines get their marker; nothing else changes. */
function seal(file) {
  if (!fs.existsSync(file)) return null
  const st = recover(file)
  heads.set(file, st)
  return st.h
}

const tsOf = (e) => (e && (e.ts || e.at)) || ''

/**
 * Check a file's chain.
 * → { ok, lines, entries, sealedBefore, unsealed, segments, head, notes[], broken: { line, why } | null }
 *   lines: physical lines; entries: lines that are not markers.
 */
function verify(file) {
  const lines = readLines(file)
  let expected = null
  let pending = [] // unchained lines waiting for their seal
  let pendingStart = 0
  let entries = 0
  let sealedBefore = 0
  let segments = 0
  let head = null
  const notes = []
  const fail = (line, why) => ({ ok: false, lines: lines.length, entries, sealedBefore, unsealed: 0, segments, head, notes, broken: { line, why } })
  for (let i = 0; i < lines.length; i++) {
    const n = i + 1
    const raw = lines[i]
    if (!raw.trim()) return fail(n, `Line ${n} is empty: something was removed or cut there.`)
    const L = parseLine(raw)
    if (!L.e) return fail(n, `Line ${n} cannot be read: it was changed or cut off.`)
    if (!L.h) {
      if (!pending.length) pendingStart = n
      pending.push(raw)
      continue
    }
    if (sha(L.body) !== L.h) return fail(n, `Line ${n} was changed after it was written.`)
    const e = L.e
    if (e.chain === 'start') {
      if (e.why === 'retention') {
        if (i !== 0 || (e.prev ?? null) !== null) return fail(n, `Line ${n} claims that older entries were removed, but it is not at the start of the file.`)
        segments++
        expected = e.continues || L.h
        head = expected
        continue
      }
      if (e.earlier) {
        if (pending.length !== e.earlier.lines || sha(pending.join('\n')) !== e.earlier.sha256) {
          return fail(pendingStart || n, `The ${e.earlier.lines} entr${e.earlier.lines === 1 ? 'y' : 'ies'} written before the record was sealed (above line ${n}) were changed, removed or added to.`)
        }
        sealedBefore += pending.length
        // Lines written in between by something that does not chain (an older
        // OpenLex, an edit) were sealed when OpenLex next wrote: say so.
        if (expected !== null) notes.push(`${pending.length} entr${pending.length === 1 ? 'y' : 'ies'} at line ${pendingStart} ${pending.length === 1 ? 'was' : 'were'} written without a fingerprint (for example by an older version of OpenLex) and sealed afterwards.`)
        pending = []
      } else if (pending.length) return fail(pendingStart, `Line ${pendingStart} was added without being sealed.`)
      if ((e.prev ?? null) !== expected) return fail(n, `The chain does not link up at line ${n}: an entry before it was removed, moved or added.`)
      segments++
      expected = L.h
      head = L.h
      continue
    }
    if (pending.length) return fail(pendingStart, `Line ${pendingStart} was added without being sealed.`)
    if ((e.prev ?? null) !== expected) {
      return fail(n, i === 0 ? `Line 1 does not start the record: earlier entries were removed.` : `The chain does not link up at line ${n}: an entry before it was removed, moved or added.`)
    }
    if (i === 0) segments++
    entries++
    expected = L.h
    head = L.h
  }
  if (pending.length) notes.push(`${pending.length} entr${pending.length === 1 ? 'y' : 'ies'} at the end (from line ${pendingStart}) ${pending.length === 1 ? 'has' : 'have'} no fingerprint yet; OpenLex seals ${pending.length === 1 ? 'it' : 'them'} the next time it writes.`)
  return { ok: true, lines: lines.length, entries, sealedBefore, unsealed: pending.length, segments, head, notes, broken: null }
}

/**
 * Retention: remove the lines older than `cutoffIso` from the start of a
 * file and start a new chain segment with a marker that says how many
 * entries were removed and from when to when. Refuses on a broken chain
 * (a removal must never hide a change). → { removed, from, to } | null
 */
function prune(file, cutoffIso, now = new Date()) {
  const v = verify(file)
  if (!v.ok) throw Object.assign(new Error(`The record in ${path.basename(file)} has a change in it (${v.broken.why}) — old entries were not removed. Export and keep it first.`), { code: 'CHAIN_BROKEN' })
  const lines = readLines(file).map(parseLine)
  // The cut: before the first line at or after the cutoff; never inside an
  // unsealed run (its seal marker below covers it).
  let k = lines.findIndex((L) => L.e && tsOf(L.e) >= cutoffIso)
  if (k < 0) k = lines.length
  while (k > 0 && !lines[k - 1].h) k--
  if (k === 0) return null
  const gone = lines.slice(0, k)
  const removedEntries = gone.filter((L) => L.e && L.e.chain !== 'start')
  const lastH = gone[gone.length - 1].h
  const stamps = removedEntries.map((L) => tsOf(L.e)).filter(Boolean).sort()
  const removed = { count: removedEntries.length, from: stamps[0] || null, to: stamps[stamps.length - 1] || null }
  const marker = chained({ ts: now.toISOString(), chain: 'start', why: 'retention', removed, continues: lastH }, null)
  const kept = lines.slice(k).map((L) => L.raw)
  const text = `${[marker.line, ...kept].join('\n')}\n`
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, text)
  fs.renameSync(tmp, file)
  let h = lastH
  for (const L of lines.slice(k)) if (L.h) h = L.h
  heads.set(file, { h, size: Buffer.byteLength(text) })
  return removed
}

/** Forget what is in memory (tests; a file replaced from outside). */
function reset(file) { if (file) heads.delete(file); else heads.clear() }

module.exports = { append, seal, verify, prune, reset, parseLine, sha, tsOf, withLock, LOCK_TIMEOUT_MS }
