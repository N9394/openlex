'use strict'
/**
 * Native save-file for the renderer (lexvault:saveFile).
 *
 * The renderer's `URL.createObjectURL + a.click()` pattern silently fails
 * with contextIsolation=true — no save dialog appears, no file lands. This
 * handler instead: renderer hands over the bytes + a suggested filename,
 * main shows showSaveDialog, writes the bytes, returns the path saved (or
 * null if the user cancelled).
 *
 * The suggested name is renderer/AI-influenced input, so it is sanitised
 * to a plain basename before it can preselect a dialog target (f74 F12:
 * `../../.bashrc`-style names must not survive into defaultPath), and the
 * bytes are size-capped before the dialog is shown (unbounded bytes would
 * be a memory/disk DoS from a compromised renderer). A name or payload
 * that fails either check never reaches the dialog.
 *
 * When the renderer passes an absolute `defaultPath` (the engine-suggested
 * target: the matter folder, or the records folder for the AI record), the
 * dialog defaults THERE instead of Downloads (F-10/F-26), and nothing is
 * written unless the user confirms with "Speichern" — Cancel creates no
 * file anywhere. The returned `path` is exactly the path that was written
 * (F-12), so the confirmation line shows it verbatim.
 *
 * Electron pieces (dialog, downloads dir, target window, fs write) are
 * injected, so the handler is unit-tested with fakes that count dialog
 * shows and writes (desktop/electron/test/ipc-boundary.test.js).
 */

const fs = require('fs')
const path = require('path')

/** Largest export the renderer may save through this IPC (64 MiB). */
const MAX_SAVE_BYTES = 64 * 1024 * 1024

const FALLBACK_NAME = 'openlex-export'

/**
 * Reduce a suggested filename to a plain basename: strip directory parts
 * for both POSIX and Windows separators (on any host OS), control
 * characters, leading dots and trailing dots/spaces. Falls back to
 * FALLBACK_NAME when nothing usable remains; long names are capped at
 * 200 chars with the extension kept.
 */
function sanitizeSuggestedName(suggestedName) {
  let name = String(suggestedName || FALLBACK_NAME)
  name = name.replace(/[\u0000-\u001f\u007f]/g, '')
  // Windows-illegal filename characters (incl. ':' drive/ADS separators):
  // the dialog runs on the host OS, and no legitimate export name needs them.
  name = name.replace(/[<>:"|?*]/g, '')
  name = name.replace(/\\/g, '/')
  const parts = name.split('/').filter(Boolean)
  name = parts.length ? parts[parts.length - 1] : ''
  name = name.trim().replace(/^\.+/, '').replace(/[. ]+$/, '')
  if (!name) return FALLBACK_NAME
  // Windows reserved device names cannot be files there; suffix past them.
  const stem = name.split('.')[0]
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(stem)) name = `_${name}`
  if (name.length > 200) {
    const dot = name.lastIndexOf('.')
    const ext = dot > 0 && name.length - dot <= 11 ? name.slice(dot) : ''
    name = name.slice(0, 200 - ext.length) + ext
  }
  return name
}

/**
 * Convert an IPC bytes payload to a Buffer, refusing anything over
 * MAX_SAVE_BYTES. For ArrayBuffer/view/array payloads the size is read
 * from the payload itself before any conversion. Views are converted
 * byte-accurately from (buffer, byteOffset, byteLength) — Buffer.from(view)
 * would be element-wise for typed arrays and empty for a DataView. Throws
 * a named error the handler surfaces to the caller.
 */
function toSaveBuffer(bytes) {
  let size = null
  if (bytes instanceof ArrayBuffer) size = bytes.byteLength
  else if (ArrayBuffer.isView(bytes)) size = bytes.byteLength
  else if (Array.isArray(bytes)) size = bytes.length
  if (size !== null) {
    if (size > MAX_SAVE_BYTES) {
      throw new Error(`saveFile: file too large (${size} bytes, max ${MAX_SAVE_BYTES})`)
    }
    if (ArrayBuffer.isView(bytes)) return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    return Buffer.from(bytes)
  }
  const buf = Buffer.from(bytes)
  if (buf.length > MAX_SAVE_BYTES) {
    throw new Error(`saveFile: file too large (${buf.length} bytes, max ${MAX_SAVE_BYTES})`)
  }
  return buf
}


const FILTERS = {
  docx: { name: 'Word Document', extensions: ['docx'] },
  pdf: { name: 'PDF Document', extensions: ['pdf'] },
  csv: { name: 'CSV', extensions: ['csv'] },
  md: { name: 'Markdown', extensions: ['md'] },
  txt: { name: 'Text', extensions: ['txt'] },
  json: { name: 'JSON', extensions: ['json'] },
}

/** Dialog filters for a suggested filename's extension. */
function filtersFor(fname) {
  const ext = fname.includes('.') ? fname.split('.').pop().toLowerCase() : 'bin'
  return FILTERS[ext] ? [FILTERS[ext], { name: 'All', extensions: ['*'] }] : [{ name: 'All', extensions: ['*'] }]
}

/** Create `dir` when it is a real (absolute) path; relative fake paths in tests stay untouched. */
function ensureDir(dir) {
  if (path.isAbsolute(dir)) fs.mkdirSync(dir, { recursive: true })
}

/**
 * The shared save flow: cap + sanitise first (never a dialog for a bad
 * payload), dialog defaulting to the engine-suggested absolute path when
 * given (else Downloads + sanitised name), write ONLY on confirm.
 * → { ok: true, path } | { ok: false, cancelled: true } | { ok: false, error }
 */
async function runSaveDialog({ dialog, window: win, downloadsDir, writeFileSync, log }, payload = {}) {
  try {
    const buf = toSaveBuffer(payload.bytes)
    const fname = sanitizeSuggestedName(payload.suggestedName)
    const downloads = typeof downloadsDir === 'function' ? downloadsDir() : downloadsDir
    const suggested = typeof payload.defaultPath === 'string' && path.isAbsolute(payload.defaultPath)
      ? payload.defaultPath
      : path.join(downloads, fname)
    // Best effort only: the dialog usually needs the folder to exist
    // (matter/records folders are created on first confirmed export, not
    // on render). If it cannot be created, still show the dialog so the
    // user can pick another location; the post-confirm ensureDir below is
    // the one that must succeed. On Cancel no file appears anywhere.
    try { ensureDir(path.dirname(suggested)) } catch { /* the dialog decides */ }
    const res = await dialog.showSaveDialog(win, { defaultPath: suggested, filters: filtersFor(fname) })
    if (!res || res.canceled || !res.filePath) return { ok: false, cancelled: true }
    ensureDir(path.dirname(res.filePath))
    writeFileSync(res.filePath, buf)
    return { ok: true, path: res.filePath }
  } catch (err) {
    if (log) log.warn('[saveFile] failed:', err.message)
    return { ok: false, error: err.message }
  }
}

/**
 * Build the save-file IPC handler from its Electron dependencies.
 * downloadsDir may be a string or a getter (the OS Downloads folder can
 * be relocated while the app runs; main.js passes a getter).
 */
function createSaveFileHandler({ dialog, downloadsDir, getWindow, writeFileSync = fs.writeFileSync, log = console }) {
  return async (_e, payload = {}) => runSaveDialog(
    { dialog, window: getWindow(), downloadsDir, writeFileSync, log }, payload)
}

/**
 * Direct form (PR #170's callers/tests): deps { dialog, window, downloadsDir, writeFileSync? },
 * payload { suggestedName, bytes, defaultPath? }.
 */
async function saveFileWithDialog(deps, payload = {}) {
  return runSaveDialog(
    { dialog: deps.dialog, window: deps.window, downloadsDir: deps.downloadsDir, writeFileSync: deps.writeFileSync || fs.writeFileSync },
    payload)
}

module.exports = { createSaveFileHandler, saveFileWithDialog, filtersFor, sanitizeSuggestedName, toSaveBuffer, MAX_SAVE_BYTES }
