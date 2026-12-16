"use strict"
/**
 * Owner-only filesystem writes for client-bearing stores under DATA_DIR.
 *
 * A `mode` passed to writeFileSync only applies when the file is created, and
 * appendFileSync never changes an existing file's mode: a store first written
 * under a permissive umask stays group/other-readable forever. One helper
 * keeps the invariant in one place - a client-text file is 0600 and its
 * directory 0700 - so the protection comes from the application, not from the
 * launcher's umask.
 *
 *   const pf = require('./private_fs')
 *   pf.writeFileSync(file, text)        // instead of fs.writeFileSync
 *   pf.appendFileSync(log, line)        // instead of fs.appendFileSync
 */

const fs = require('fs')
const path = require('path')

const FILE_MODE = 0o600
const DIR_MODE = 0o700

/** Create `dir` (and parents) owner-only; an existing directory keeps its mode. */
function mkdirSync(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE })
}

/** Tighten `file` if it was created wider (an older version, another umask). */
function tighten(file) {
  try {
    if (fs.statSync(file).mode & 0o077) fs.chmodSync(file, FILE_MODE)
  } catch { /* raced away; the next write recreates it 0600 */ }
}

/** fs options with the owner-only mode added (a bare encoding string is allowed). */
function privateOptions(options, mode) {
  return typeof options === 'string' ? { encoding: options, mode } : { ...options, mode }
}

/** writeFileSync for a client-bearing file: parent 0700, file 0600. */
function writeFileSync(file, data, options = {}) {
  mkdirSync(path.dirname(file))
  fs.writeFileSync(file, data, privateOptions(options, FILE_MODE))
  tighten(file)
}

/** appendFileSync for a client-bearing log: parent 0700, file 0600. */
function appendFileSync(file, data, options = {}) {
  mkdirSync(path.dirname(file))
  fs.appendFileSync(file, data, privateOptions(options, FILE_MODE))
  tighten(file)
}

/**
 * Known client-bearing directories under DATA_DIR: conversation, document,
 * draft, list, matter, evidence, memory, saved, panel, investigation,
 * diligence, batch, analysis, library, grid, plan and redaction stores.
 */
const CLIENT_DIRS = [
  'sessions', 'attachments', 'drafts', 'lists', 'chain', 'memory', 'saved', 'panels',
  'investigations', 'diligence', 'batches', 'analyses', 'library', 'grids', 'plans', 'redact',
]

/** Secret-bearing directories under DATA_DIR. */
const SECRET_DIRS = ['run', 'secrets']

/** Client-bearing or secret files that sit directly in DATA_DIR. */
const CLIENT_FILES = [
  'matters.json', 'monitors.json', 'monitor-alerts.jsonl', 'alerts.jsonl',
  'sidecar-turndump.jsonl', 'providers.json', 'openlex.json', 'policy.json', 'spend.json',
]

/** chmod one path to the owner-only mode when it is wider; symlinks are left alone. */
function harden(p) {
  let st
  try { st = fs.lstatSync(p) } catch { return 0 }
  if (st.isSymbolicLink()) return 0
  const want = st.isDirectory() ? DIR_MODE : FILE_MODE
  if ((st.mode & 0o077) === 0) return 0
  try { fs.chmodSync(p, want); return 1 } catch { return 0 }
}

function hardenTree(dir, depth = 3) {
  let n = harden(dir)
  if (depth <= 0) return n
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return n }
  for (const e of entries) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) n += hardenTree(p, depth - 1)
    else if (e.isFile()) n += harden(p)
  }
  return n
}

/**
 * One-time migration on boot: a file an older version wrote under a permissive
 * umask keeps its 0644 until it is written again - and a stale hub token stays
 * the live auth secret meanwhile. Tighten the known client and secret paths.
 * Returns how many paths changed.
 */
function hardenDataDir(dataDir) {
  let n = 0
  for (const d of [...CLIENT_DIRS, ...SECRET_DIRS]) n += hardenTree(path.join(dataDir, d))
  for (const f of CLIENT_FILES) n += harden(path.join(dataDir, f))
  return n
}

module.exports = {
  mkdirSync, writeFileSync, appendFileSync, hardenDataDir, harden, FILE_MODE, DIR_MODE,
}
