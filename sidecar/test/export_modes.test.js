"use strict"
/**
 * Exported client documents are owner-only (P3 census:
 * research/openlex-export-paths-2026-12-16.md).
 *
 *   node --test test/export_modes.test.js
 *
 * Exports leave DATA_DIR through workspace.js, so the private-store fix does
 * not cover them. Under the permissive desktop umask 022, a matter memo and a
 * list export must still land 0600 in a 0700 folder - and the workspace parent
 * the user chose (Documents, 0755 here) must keep its mode. POSIX only.
 */

const { test, after } = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const skipPosix = process.platform === 'win32' ? 'POSIX file modes only (Windows: user-profile ACLs)' : false
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-export-modes-data-'))
const WS = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-export-modes-ws-'))
fs.chmodSync(WS, 0o755) // a real workspace parent (Documents) is made under the default umask
process.env.LEXVAULT_DATA_DIR = DATA
process.env.OPENLEX_WORKSPACE = WS
process.env.OPENLEX_MONITORS = '0'
process.umask(0o022)

const matters = require('../src/matters')
const overview = require('../src/overview')
const lists = require('../src/lists')

const mode = (p) => fs.statSync(p).mode & 0o777

test('an exported matter memo is 0600 in a 0700 folder', { skip: skipPosix }, () => {
  const m = matters.create({ title: 'Acme lease', client: 'Acme GmbH' })
  const { file } = overview.exportMemo(m.id, 'md')
  assert.strictEqual(mode(file), 0o600)
  assert.strictEqual(mode(path.dirname(file)), 0o700)
  assert.match(fs.readFileSync(file, 'utf8'), /Acme GmbH/) // content intact
})

test('an exported list is 0600 in a 0700 folder', { skip: skipPosix }, () => {
  const l = lists.create({ title: 'Acme tasks', items: [{ text: 'Call Acme' }] })
  const { files } = lists.exportList(l.id)
  assert.ok(files.length >= 3)
  for (const f of files) {
    assert.strictEqual(mode(f), 0o600, f)
    assert.strictEqual(mode(path.dirname(f)), 0o700, f)
  }
  assert.match(fs.readFileSync(files.find((f) => f.endsWith('.csv')), 'utf8'), /Call Acme/)
})

test('the workspace parent keeps the mode the user chose', { skip: skipPosix }, () => {
  assert.strictEqual(mode(WS), 0o755)
})

after(() => {
  fs.rmSync(DATA, { recursive: true, force: true })
  fs.rmSync(WS, { recursive: true, force: true })
})
