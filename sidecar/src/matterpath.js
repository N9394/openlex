'use strict'
/**
 * Per-matter workspace paths (MF1): one write key from matterkey.js, and a
 * legacy label folder that is only read as a fallback, so no existing file
 * becomes unreadable before the owner decides on a migration.
 *
 * Resolution order for reads: the new key folder first, then the legacy
 * label folder. Writes always use the new key.
 */

const fs = require('fs')
const path = require('path')
const { matterKey } = require('./matterkey')

const ws = () => require('./workspace')

/** The old human label ("<number> <title>" | title | default); kept for the legacy fallback. */
function matterLabel(matterId) {
  const m = matterId ? require('./matters').get(matterId) : null
  return m ? (m.number ? `${m.number} ${m.title}` : m.title) : 'default'
}

/** The folder a matter writes to now: the id-derived key. */
function folder(matterId) {
  return ws().matterFolder(matterKey(matterId))
}

/** The pre-MF1 label folder (read-only fallback; never a write target). */
function legacyFolder(matterId) {
  return ws().matterFolder(matterLabel(matterId))
}

/** Read candidates in resolution order: new key first, legacy label second. */
function readFolders(matterId) {
  const out = []
  for (const f of [folder(matterId), legacyFolder(matterId)]) if (!out.includes(f)) out.push(f)
  return out
}

/** The first read candidate that exists on disk, else the new key folder. */
function readFolder(matterId) {
  const base = ws().base()
  return readFolders(matterId).find((f) => fs.existsSync(path.join(base, f))) || folder(matterId)
}

/** A matter looked up by id or by its legacy label (some callers only have a name). */
function resolveMatter(value) {
  const v = String(value || '').trim()
  if (!v) return null
  const list = require('./matters').list({ includeClosed: true })
  return list.find((m) => m.id === v) || list.find((m) => matterLabel(m.id) === v) || null
}

/** Write folder for a matter id or legacy label; an unknown value keeps the old sanitiser. */
function folderFor(value) {
  const m = resolveMatter(value)
  return m ? folder(m.id) : ws().matterFolder(value)
}

/**
 * Rewrites a front-end save path whose first segment is a matter folder
 * (legacy or new) to the canonical key, so old clients cannot write into a
 * legacy folder. Other paths are returned unchanged.
 */
function normaliseSavePath(matterId, relPath) {
  const rel = String(relPath || '')
  if (!matterId || !rel) return rel
  const [first, ...rest] = rel.split('/')
  if (![folder(matterId), legacyFolder(matterId)].includes(first)) return rel
  return [folder(matterId), ...rest].join('/')
}

module.exports = {
  matterLabel, folder, legacyFolder, readFolders, readFolder, resolveMatter, folderFor,
  normaliseSavePath,
}
