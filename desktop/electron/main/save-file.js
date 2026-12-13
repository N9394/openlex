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

/**
 * Build the save-file IPC handler from its Electron dependencies.
 * downloadsDir may be a string or a getter (the OS Downloads folder can
 * be relocated while the app runs; main.js passes a getter).
 */
function createSaveFileHandler({ dialog, downloadsDir, getWindow, writeFileSync = fs.writeFileSync, log = console }) {
  const downloads = () => (typeof downloadsDir === 'function' ? downloadsDir() : downloadsDir)
  return async (_e, { suggestedName, bytes } = {}) => {
    try {
      // Cap first: an oversize (or missing) payload never shows a dialog.
      const buf = toSaveBuffer(bytes)
      const fname = sanitizeSuggestedName(suggestedName)
      const ext = fname.includes('.') ? fname.split('.').pop().toLowerCase() : 'bin'
      const filterMap = {
        docx: { name: 'Word Document', extensions: ['docx'] },
        pdf: { name: 'PDF Document', extensions: ['pdf'] },
        csv: { name: 'CSV', extensions: ['csv'] },
        md: { name: 'Markdown', extensions: ['md'] },
        txt: { name: 'Text', extensions: ['txt'] },
        json: { name: 'JSON', extensions: ['json'] },
      }
      const filters = filterMap[ext] ? [filterMap[ext], { name: 'All', extensions: ['*'] }]
        : [{ name: 'All', extensions: ['*'] }]
      const res = await dialog.showSaveDialog(getWindow(), {
        defaultPath: path.join(downloads(), fname),
        filters,
      })
      if (res.canceled || !res.filePath) return { ok: false, cancelled: true }
      writeFileSync(res.filePath, buf)
      return { ok: true, path: res.filePath }
    } catch (err) {
      log.warn('[saveFile] failed:', err.message)
      return { ok: false, error: err.message }
    }
  }
}

module.exports = { createSaveFileHandler, sanitizeSuggestedName, toSaveBuffer, MAX_SAVE_BYTES }
