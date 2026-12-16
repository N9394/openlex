'use strict'
/**
 * The native save dialog (main/save-file.js), the F-10/F-26/F-12 contract:
 * the dialog defaults to the engine-suggested path (matter/records
 * folder), Cancel writes NOTHING, and on confirm the file lands exactly
 * at the dialog's path — which is the path returned to the renderer
 * verbatim, so the confirmation line can never mangle it (F-12).
 *
 *   node --test desktop/electron/test/save_file.test.js
 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { saveFileWithDialog } = require('../main/save-file')

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-savefile-'))
const filesUnder = (dir) => {
  const out = []
  const walk = (d, rel) => {
    if (!fs.existsSync(d)) return
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) walk(path.join(d, e.name), r)
      else out.push(r)
    }
  }
  walk(dir, '')
  return out.sort()
}

test('Cancel writes no file anywhere and defaults to the suggested matter path', async () => {
  const root = tmp()
  const suggested = path.join(root, 'Users', 'nicol', 'LexVault', '2026-0042_Matter', 'saved-note.docx')
  let seen = null
  const dialog = { showSaveDialog: async (_win, opts) => { seen = opts; return { canceled: true, filePath: undefined } } }
  const r = await saveFileWithDialog(
    { dialog, window: null, downloadsDir: path.join(root, 'Downloads') },
    { suggestedName: 'saved-note.docx', bytes: new Uint8Array([1, 2, 3]).buffer, defaultPath: suggested }
  )
  assert.deepStrictEqual(r, { ok: false, cancelled: true })
  assert.strictEqual(seen.defaultPath, suggested, 'the dialog defaults to the suggested path, not Downloads')
  assert.deepStrictEqual(filesUnder(root), [], 'no file may be written on Cancel')
  fs.rmSync(root, { recursive: true, force: true })
})

test('confirm writes the bytes at the dialog path and returns it verbatim (F-12)', async () => {
  const root = tmp()
  // The audit's mangled case: a username whose letter must not drop.
  const confirmed = path.join(root, 'Users', 'nicol', 'LexVault', 'records', 'ai-record-2026-12-14-18-16.csv')
  const dialog = { showSaveDialog: async () => ({ canceled: false, filePath: confirmed }) }
  const r = await saveFileWithDialog(
    { dialog, window: null, downloadsDir: path.join(root, 'Downloads') },
    { suggestedName: 'ai-record-2026-12-14-18-16.csv', bytes: new TextEncoder().encode('a,b\n1,2\n').buffer }
  )
  assert.strictEqual(r.ok, true)
  assert.strictEqual(r.path, confirmed, 'the confirmed path is returned character-for-character')
  assert.strictEqual(fs.readFileSync(confirmed, 'utf8'), 'a,b\n1,2\n')
  fs.rmSync(root, { recursive: true, force: true })
})

test('without a suggestion the dialog still defaults to Downloads (legacy callers)', async () => {
  const root = tmp()
  let seen = null
  const dialog = { showSaveDialog: async (_w, opts) => { seen = opts; return { canceled: true } } }
  await saveFileWithDialog(
    { dialog, window: null, downloadsDir: path.join(root, 'Downloads') },
    { suggestedName: 'note.md', bytes: new Uint8Array([65]).buffer }
  )
  assert.strictEqual(seen.defaultPath, path.join(root, 'Downloads', 'note.md'))
  assert.ok(seen.filters.some((f) => f.extensions.includes('md')), 'Markdown filter offered')
  fs.rmSync(root, { recursive: true, force: true })
})

test('a failed write is an error, not a silent success or a cancel (PDF explains itself)', async () => {
  const root = tmp()
  const target = path.join(root, 'matter', 'note.pdf')
  const dialog = { showSaveDialog: async () => ({ canceled: false, filePath: target }) }
  const r = await saveFileWithDialog(
    { dialog, window: null, downloadsDir: root, writeFileSync: () => { throw new Error('disk full (ENOSPC)') } },
    { suggestedName: 'note.pdf', bytes: new Uint8Array([37, 80, 68, 70]).buffer, defaultPath: target }
  )
  assert.strictEqual(r.ok, false)
  assert.strictEqual(r.cancelled, undefined)
  assert.match(r.error, /ENOSPC/)
  assert.deepStrictEqual(filesUnder(root), [])
  fs.rmSync(root, { recursive: true, force: true })
})
