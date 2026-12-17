"use strict"
/**
 * One matter-folder key (MF1): id-derived, injective, rename-stable, with a
 * legacy label folder that stays readable. Plus the MF4 dot-label guard.
 *
 *   node --test test/matter_key.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-mf1-'))
process.env.LEXVAULT_DATA_DIR = DATA
process.env.OPENLEX_WORKSPACE = path.join(DATA, 'ws')

const matters = require('../src/matters')
const ws = require('../src/workspace')
const { matterKey } = require('../src/matterkey')
const mp = require('../src/matterpath')

test.after(() => fs.rmSync(DATA, { recursive: true, force: true }))

test('the key is injective, including ids that are not m_<hex>', () => {
  const ids = ['m_ab12cd34ef56', 'a/b', 'a_b', 'a_5f_b', 'a b', '.', '..', '.openlex', '', 'k_a', 'm_AB12']
  const keys = ids.map(matterKey)
  assert.strictEqual(new Set(keys).size, keys.length, keys.join(' '))
  for (const key of keys) assert.ok(!['.', '..', '.openlex'].includes(key), key)
})

test('P4: two matters whose labels sanitise equal get different folders', () => {
  const a = matters.create({ title: 'Müller & Söhne' })
  const b = matters.create({ title: 'Müller / Söhne' })
  assert.strictEqual(mp.legacyFolder(a.id), mp.legacyFolder(b.id), 'the legacy key really collides')
  assert.notStrictEqual(mp.folder(a.id), mp.folder(b.id))
})

test('P7 and legacy read: rename keeps the folder, reads fall back to the label folder', () => {
  const m = matters.create({ title: 'Legacy Matter' })
  const legacy = mp.legacyFolder(m.id)
  const keyed = mp.folder(m.id)
  assert.strictEqual(legacy, 'Legacy_Matter')
  fs.mkdirSync(path.join(ws.base(), legacy), { recursive: true })
  fs.writeFileSync(path.join(ws.base(), legacy, 'old.md'), 'old')
  assert.strictEqual(mp.readFolder(m.id), legacy, 'fallback when the new key folder is absent')
  matters.update(m.id, { title: 'Renamed Matter' })
  assert.strictEqual(mp.folder(m.id), keyed, 'a rename never moves the folder')
  assert.strictEqual(mp.legacyFolder(m.id), 'Renamed_Matter', 'the fallback follows the current label')
  // A pre-rename label folder has no id on disk and cannot be told apart from
  // another matter that took the old title; migrating it is an owner decision.
  assert.ok(!mp.readFolders(m.id).includes(legacy))
  fs.mkdirSync(path.join(ws.base(), keyed), { recursive: true })
  fs.writeFileSync(path.join(ws.base(), keyed, 'new.md'), 'new')
  assert.strictEqual(mp.readFolder(m.id), keyed, 'the new key wins when it exists')
  assert.deepStrictEqual(mp.readFolders(m.id), [keyed, 'Renamed_Matter'])
})

test('MF4: dot labels resolve to a strict child, never .openlex', () => {
  for (const label of ['.', '..', '.openlex', '']) {
    const segment = ws.matterFolder(label)
    const abs = ws.resolve(segment)
    assert.ok(abs.startsWith(ws.base() + path.sep), `${label} -> ${abs}`)
    assert.ok(!abs.startsWith(path.join(ws.base(), '.openlex')), `${label} -> ${abs}`)
  }
  assert.strictEqual(ws.matterFolder('normal matter'), 'normal_matter')
})

test('a matter-scoped save path is canonicalised for old clients', () => {
  const m = matters.create({ title: 'Client Matter' })
  const legacy = mp.legacyFolder(m.id)
  const keyed = mp.folder(m.id)
  assert.strictEqual(mp.normaliseSavePath(m.id, `${legacy}/answer.md`), `${keyed}/answer.md`)
  assert.strictEqual(mp.normaliseSavePath(m.id, `${keyed}/sub/a.md`), `${keyed}/sub/a.md`)
  assert.strictEqual(mp.normaliseSavePath(m.id, 'elsewhere/a.md'), 'elsewhere/a.md')
  assert.strictEqual(mp.normaliseSavePath(null, `${legacy}/a.md`), `${legacy}/a.md`)
})
