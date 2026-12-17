"use strict"
/**
 * Safe JSON store read (CS1-CS2).
 *
 * Distinguishes "no store yet" (ENOENT -> null, caller uses its default) from a
 * corrupt or wrong-shape store (parse/validation failure -> keep the bytes as
 * <store>.corrupt-<ts> and throw a typed error). Mutators must not write after a
 * failed read; the corrupt file stays in place so the error keeps surfacing.
 */

const fs = require('fs')
const path = require('path')

class CorruptStoreError extends Error {
  constructor(filePath, cause, keptPath) {
    const base = path.basename(filePath)
    const reason = cause && cause.message ? cause.message : String(cause)
    super(`Corrupt store ${base}: ${reason}${keptPath ? ` (kept as ${path.basename(keptPath)})` : ''}`)
    this.name = 'CorruptStoreError'
    this.code = 'CORRUPT_STORE'
    this.storePath = filePath
    this.keptPath = keptPath || null
    this.cause = cause
  }
}

function preserveCorrupt(filePath) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const kept = `${filePath}.corrupt-${stamp}`
  try {
    fs.copyFileSync(filePath, kept)
    return kept
  } catch {
    return null
  }
}

/**
 * Read and parse a JSON store.
 * @param {string} filePath
 * @param {{ label?: string, validate?: (data: any) => boolean }} opts
 * @returns {any|null} parsed data, or null when the file does not exist
 * @throws {CorruptStoreError} on parse error or invalid shape (file is preserved)
 * @throws {Error} on unreadable file (non-ENOENT fs error)
 */
function readJsonStore(filePath, opts = {}) {
  let raw
  try {
    raw = fs.readFileSync(filePath, 'utf8')
  } catch (err) {
    if (err && err.code === 'ENOENT') return null
    throw err
  }
  let data
  try {
    data = JSON.parse(raw)
  } catch (err) {
    const kept = preserveCorrupt(filePath)
    throw new CorruptStoreError(filePath, err, kept)
  }
  if (typeof opts.validate === 'function' && !opts.validate(data)) {
    const kept = preserveCorrupt(filePath)
    throw new CorruptStoreError(filePath, new Error(`invalid ${opts.label || 'store'} shape`), kept)
  }
  return data
}

module.exports = { readJsonStore, CorruptStoreError, preserveCorrupt }
