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

/** writeFileSync for a client-bearing file: parent 0700, file 0600. */
function writeFileSync(file, data, options = {}) {
  mkdirSync(path.dirname(file))
  fs.writeFileSync(file, data, { ...options, mode: FILE_MODE })
  tighten(file)
}

/** appendFileSync for a client-bearing log: parent 0700, file 0600. */
function appendFileSync(file, data, options = {}) {
  mkdirSync(path.dirname(file))
  fs.appendFileSync(file, data, { ...options, mode: FILE_MODE })
  tighten(file)
}

module.exports = { mkdirSync, writeFileSync, appendFileSync, FILE_MODE, DIR_MODE }
