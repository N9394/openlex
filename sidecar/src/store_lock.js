"use strict"
/**
 * Cross-process lock around a store's read-modify-write.
 *
 * Two processes share one data directory in real installs (the stdio MCP
 * server and the sidecar, or two sidecars on different ports), and
 * `read() -> change -> write()` over one JSON file is not atomic: the last
 * writer wins and silently drops the other's records.
 *
 * The lock is a file next to the store (`<store>.lock`), written to a private
 * temp name first and hard-linked into place, so a lock that exists always
 * carries an owner. Ownership is pid + process start time + a random token:
 * a waiter steals only when the pid is dead (or reused, proven by a different
 * start time); the file's age is never a steal criterion. Release checks the
 * token, so a process whose lock was stolen cannot unlink the successor's.
 * A waiter that cannot get the lock in LOCK_TIMEOUT_MS throws - never a
 * silent fallback to an unlocked write.
 *
 *   const { withLock } = require('./store_lock')
 *   withLock(STORE, () => { const d = read(); change(d); write(d) })
 *
 * Same design as the chain's per-append lock (pod/4baf7dd6ba25-chain-lock);
 * the two should be unified once that lands.
 */

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

// A hold is a read + a small write (sub-millisecond to a few ms; the chain
// measured ~0.2 ms). 5 s is orders of magnitude above a normal hold and
// short enough not to hang a request; a stuck holder is recovered by its
// dead pid, not by stealing a live lock.
const LOCK_TIMEOUT_MS = 5000
const LOCK_RETRY_MS = 10
const OWN_START = processStart(process.pid)
let lockSeq = 0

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

/** Take the lock for `file`; throws (never falls back) on timeout. */
function acquireLock(file, timeoutMs = LOCK_TIMEOUT_MS) {
  const lock = `${file}.lock`
  fs.mkdirSync(path.dirname(lock), { recursive: true, mode: 0o700 }) // the stores are client-bearing
  const token = `${process.pid}-${Date.now().toString(36)}-${++lockSeq}`
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (tryCreateLock(lock, token)) return { lock, token }
    const owner = readLock(lock)
    if (owner && !ownerAlive(owner.pid, owner.start)) { stealLock(lock, owner); continue }
    if (Date.now() >= deadline) {
      const who = owner ? `pid ${owner.pid} (still alive)` : 'an unreadable lock (a crashed older writer?)'
      throw new Error(`store lock timeout after ${timeoutMs} ms: ${lock} is held by ${who}. If no OpenLex process is running, delete that lock file and retry.`)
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
 * Run fn while holding the lock for `file`.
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

module.exports = { withLock, acquireLock, releaseLock, LOCK_TIMEOUT_MS }
