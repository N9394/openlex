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
 * Electron pieces (dialog, downloads dir, target window, fs write) are
 * injected, so the handler is unit-tested with fakes that count dialog
 * shows and writes (desktop/electron/test/ipc-boundary.test.js).
 */

const fs = require('fs')
const path = require('path')

/** Build the save-file IPC handler from its Electron dependencies. */
function createSaveFileHandler({ dialog, downloadsDir, getWindow, writeFileSync = fs.writeFileSync, log = console }) {
  return async (_e, { suggestedName, bytes } = {}) => {
    try {
      const fname = String(suggestedName || 'openlex-export')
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
        defaultPath: path.join(downloadsDir, fname),
        filters,
      })
      if (res.canceled || !res.filePath) return { ok: false, cancelled: true }
      // bytes arrives as ArrayBuffer over IPC — convert to Buffer
      const buf = Buffer.from(bytes)
      writeFileSync(res.filePath, buf)
      return { ok: true, path: res.filePath }
    } catch (err) {
      log.warn('[saveFile] failed:', err.message)
      return { ok: false, error: err.message }
    }
  }
}

module.exports = { createSaveFileHandler }
