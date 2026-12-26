"use strict"
/**
 * Attachments must not read files outside the matter's folders / working folder
 * / workspace: traversal, absolute outside paths and symlink escapes are blocked.
 *
 *   node --test test/attachments_traversal.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-att-trav-'))
process.env.LEXVAULT_DATA_DIR = DATA
const WS = path.join(DATA, 'workspace')
const OUTSIDE = path.join(DATA, 'outside')

test.after(() => fs.rmSync(DATA, { recursive: true, force: true }))

test('attachments.add blocks traversal, absolute-outside and symlink escape', async () => {
  require('../src/workspace').setBase(WS)
  fs.mkdirSync(path.join(WS, 'm1'), { recursive: true })
  fs.mkdirSync(OUTSIDE)
  fs.writeFileSync(path.join(WS, 'm1', 'allowed.txt'), 'ALLOWED CONTENT')
  const canary = 'CANARY-SECRET-' + Math.random().toString(36).slice(2)
  fs.writeFileSync(path.join(OUTSIDE, 'canary.txt'), canary)
  try { fs.symlinkSync(path.join(OUTSIDE, 'canary.txt'), path.join(WS, 'm1', 'escape.txt')) } catch { /* no symlink rights */ }

  const attachments = require('../src/attachments')

  // control: allowed in-root file attaches and reads allowed content
  const ok = await attachments.add({ file: path.join(WS, 'm1', 'allowed.txt'), name: 'allowed.txt', matterId: null })
  assert.ok(ok && ok.id, 'allowed file should attach')
  const stored = attachments.text(ok.id)
  assert.ok(stored.includes('ALLOWED CONTENT'), 'stored text should be allowed content')
  assert.ok(!stored.includes(canary), 'stored text must not contain canary')

  // traversal
  await assert.rejects(
    () => attachments.add({ file: path.join(WS, 'm1', '..', '..', 'outside', 'canary.txt'), name: 'trav.txt', matterId: null }),
    /may not|outside|not in this matter/
  )

  // absolute outside
  await assert.rejects(
    () => attachments.add({ file: path.join(OUTSIDE, 'canary.txt'), name: 'abs.txt', matterId: null }),
    /may not|outside|not in this matter/
  )

  // symlink escape (if symlink created)
  if (fs.existsSync(path.join(WS, 'm1', 'escape.txt'))) {
    await assert.rejects(
      () => attachments.add({ file: path.join(WS, 'm1', 'escape.txt'), name: 'sym.txt', matterId: null }),
      /may not|outside|not in this matter/
    )
  }

  // canary never read
  const allText = fs.readdirSync(path.join(DATA, 'attachments')).filter((f) => f.endsWith('.txt')).map((f) => fs.readFileSync(path.join(DATA, 'attachments', f), 'utf8')).join('\n')
  assert.ok(!allText.includes(canary), 'canary must never be read into attachments')
})

test('attachments.text rejects traversal-style ids', () => {
  const attachments = require('../src/attachments')
  assert.throws(() => attachments.text('../canary'), /unknown attachment/)
  assert.throws(() => attachments.text('att_../../etc/passwd'), /unknown attachment/)
})
