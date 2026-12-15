"use strict"
/**
 * Matters (Phase 2): shared store, doc binding, privileged → local-only.
 *
 *   node --test test/matters.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-matters-'))
process.env.LEXVAULT_DATA_DIR = DATA
test.after(() => fs.rmSync(DATA, { recursive: true, force: true }))

const matters = require('../src/matters')
const policy = require('../src/policy')

test('create, list, update, close', () => {
  const m = matters.create({ title: 'Acme v. Beta', client: 'Acme GmbH', number: '2026-014' })
  assert.match(m.id, /^m_[a-f0-9]{12}$/)
  assert.strictEqual(m.policy.mode, 'local-only', 'inherits the default policy')
  assert.strictEqual(matters.list().length, 1)
  matters.update(m.id, { status: 'closed' })
  assert.strictEqual(matters.list().length, 0)
  assert.strictEqual(matters.list({ includeClosed: true }).length, 1)
  assert.throws(() => matters.update(m.id, { status: 'deleted' }), /status must be/)
  assert.throws(() => matters.create({ title: '  ' }), /title is required/)
})

test('privileged matters are pinned to local-only even when the default allows cloud', () => {
  policy.setRule(null, { mode: 'allow-list', providers: ['anthropic'] })
  const open = matters.create({ title: 'Lease review' })
  const priv = matters.create({ title: 'Internal investigation', privileged: true })
  const claude = { id: 'anthropic', local: false }
  assert.strictEqual(policy.check(claude, open.id).allowed, true)
  assert.strictEqual(policy.check(claude, priv.id).allowed, false)
  assert.strictEqual(matters.get(priv.id).policy.mode, 'local-only')
  assert.throws(() => policy.setRule(priv.id, { mode: 'allow-list', providers: ['anthropic'] }), /privileged/)
  matters.update(priv.id, { privileged: false })
  policy.setRule(priv.id, { mode: 'allow-list', providers: ['anthropic'] })
  assert.strictEqual(policy.check(claude, priv.id).allowed, true, 'once unmarked, the matter can be opened up')
})

test('a document belongs to one matter; rebinding moves it', () => {
  const a = matters.create({ title: 'A' })
  const b = matters.create({ title: 'B' })
  matters.bindDoc(a.id, 'doc-1', 'SPA draft.docx')
  assert.strictEqual(matters.forDoc('doc-1').id, a.id)
  matters.bindDoc(b.id, 'doc-1', 'SPA draft.docx')
  assert.strictEqual(matters.forDoc('doc-1').id, b.id)
  assert.strictEqual(matters.get(a.id).docs.length, 0)
  matters.unbindDoc('doc-1')
  assert.strictEqual(matters.forDoc('doc-1'), null)
})

test('active matter per client; file is written atomically with 0600', () => {
  const m = matters.create({ title: 'Active one' })
  matters.setActive('app', m.id)
  assert.strictEqual(matters.active('app').id, m.id)
  assert.strictEqual(matters.active('word'), null)
  assert.throws(() => matters.setActive('app', 'm_nope'), /unknown matter/)
  // Windows has no POSIX modes (the file sits in the user's profile, protected by its ACL).
  if (process.platform !== 'win32') assert.strictEqual(fs.statSync(matters.MATTERS_PATH).mode & 0o777, 0o600)
  assert.deepStrictEqual(fs.readdirSync(DATA).filter((f) => f.endsWith('.tmp')), [])
})

test('corrupt matters.json: reads fall back empty, every write refuses and bytes are unchanged (item65)', () => {
  const m = matters.create({ title: 'Seed matter' })
  const good = fs.readFileSync(matters.MATTERS_PATH, 'utf8')
  const refused = (corruptBytes, label, privThrows) => {
    fs.writeFileSync(matters.MATTERS_PATH, corruptBytes)
    const before = fs.readFileSync(matters.MATTERS_PATH, 'utf8')
    // Read fallback is kept (never crash): empty, indistinguishable from absent.
    assert.deepStrictEqual(matters.list({ includeClosed: true }), [], `${label}: read fallback empty`)
    assert.strictEqual(matters.get(m.id), null, `${label}: get falls back to null`)
    if (privThrows) assert.throws(() => matters.isPrivileged(m.id), SyntaxError, `${label}: isPrivileged rethrows (pre-existing)`)
    else assert.strictEqual(matters.isPrivileged(m.id), false, `${label}: isPrivileged tolerates non-object (pre-existing)`)
    for (const [name, fn] of [
      ['create', () => matters.create({ title: 'Nope' })],
      ['update', () => matters.update(m.id, { title: 'Nope' })],
      ['learnRedaction', () => matters.learnRedaction(m.id, { hide: [{ text: 'Nope' }] })],
      ['bindDoc', () => matters.bindDoc(m.id, 'doc-9', 'Nope.docx')],
      ['unbindDoc', () => matters.unbindDoc('doc-9')],
      ['setActive', () => matters.setActive('app', m.id)],
    ]) assert.throws(fn, /cannot be read/, `${label}: ${name} refuses`)
    assert.strictEqual(fs.readFileSync(matters.MATTERS_PATH, 'utf8'), before, `${label}: corrupt bytes unchanged by refused writes`)
    fs.writeFileSync(matters.MATTERS_PATH, good)
    assert.strictEqual(matters.get(m.id)?.title, 'Seed matter', `${label}: repairing the file restores reads`)
  }
  refused('[1,2,3]', 'non-object JSON', false)
  refused(good.slice(0, Math.floor(good.length / 2)), 'truncated JSON', true)
  // Absent file is unchanged: fresh-install empty, and writes work again.
  fs.rmSync(matters.MATTERS_PATH)
  assert.deepStrictEqual(matters.list({ includeClosed: true }), [], 'absent: empty registry')
  assert.strictEqual(matters.isPrivileged(m.id), false, 'absent: not privileged (ENOENT)')
  assert.ok(matters.create({ title: 'After absent' }).id, 'absent: create works')
})
