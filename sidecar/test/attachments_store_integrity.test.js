'use strict'
/**
 * Attachments store integrity: a missing or corrupt attachment (valid-looking id
 * whose file is gone) must surface as one coded plain error, and no consumer
 * may return an empty document text or crash.
 *
 *   LEXVAULT_DATA_DIR=<tmp> node --test sidecar/test/attachments_store_integrity.test.js
 */
const { describe, it, before, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-att-integ-'))
process.env.LEXVAULT_DATA_DIR = DATA

const att = require(path.resolve(__dirname, '../src/attachments.js'))

const ID = 'att_0123456789abcdef'
const ID2 = 'att_abcdef0123456789'
const DIR = path.join(DATA, 'attachments')

function reset() {
  fs.rmSync(DIR, { recursive: true, force: true })
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 })
}

function writePair(id, metaObj, text) {
  fs.writeFileSync(path.join(DIR, `${id}.json`), JSON.stringify(metaObj), { mode: 0o600 })
  fs.writeFileSync(path.join(DIR, `${id}.txt`), text, { encoding: 'utf8', mode: 0o600 })
}

describe('attachments store integrity', () => {
  it('meta rejects malformed ids with coded error', () => {
    assert.throws(() => att.meta('nope'), (e) => e instanceof Error && /unknown attachment/.test(e.message) && e.code === 'ATTACHMENT_UNKNOWN')
    assert.throws(() => att.meta('../x'), (e) => e instanceof Error && /unknown attachment/.test(e.message) && e.code === 'ATTACHMENT_UNKNOWN')
  })

  it('meta: missing json file throws coded ATTACHMENT_MISSING', () => {
    reset()
    let err
    try { att.meta(ID) } catch (e) { err = e }
    assert.ok(err, 'must throw')
    assert.equal(err.code, 'ATTACHMENT_MISSING')
    assert.match(err.message, /attachment.*not found|not found/i)
  })

  it('meta: corrupt json throws coded ATTACHMENT_CORRUPT', () => {
    reset()
    fs.writeFileSync(path.join(DIR, `${ID}.json`), '{bad json', 'utf8')
    let err
    try { att.meta(ID) } catch (e) { err = e }
    assert.ok(err, 'must throw')
    assert.equal(err.code, 'ATTACHMENT_CORRUPT')
  })

  it('text: missing txt file throws coded ATTACHMENT_MISSING', () => {
    reset()
    writePair(ID, { id: ID, name: 'x' }, '') // empty txt
    // remove txt
    fs.rmSync(path.join(DIR, `${ID}.txt`), { force: true })
    let err
    try { att.text(ID) } catch (e) { err = e }
    assert.ok(err, 'must throw')
    assert.equal(err.code, 'ATTACHMENT_MISSING')
  })

  it('text: empty txt throws coded ATTACHMENT_CORRUPT (no empty document)', () => {
    reset()
    writePair(ID, { id: ID, name: 'x' }, '')
    let err
    try { att.text(ID) } catch (e) { err = e }
    assert.ok(err, 'must throw')
    assert.equal(err.code, 'ATTACHMENT_CORRUPT')
  })

  it('load: missing file propagates coded error (no empty doc, no crash)', () => {
    reset()
    writePair(ID, { id: ID, name: 'x' }, 'hello')
    // delete txt to simulate partial store
    fs.rmSync(path.join(DIR, `${ID}.txt`), { force: true })
    let err
    try { att.load([ID]) } catch (e) { err = e }
    assert.ok(err, 'must throw')
    assert.equal(err.code, 'ATTACHMENT_MISSING')
  })

  it('load: corrupt json propagates coded error', () => {
    reset()
    fs.writeFileSync(path.join(DIR, `${ID}.json`), '{bad', 'utf8')
    fs.writeFileSync(path.join(DIR, `${ID}.txt`), 'hello', 'utf8')
    let err
    try { att.load([ID]) } catch (e) { err = e }
    assert.ok(err, 'must throw')
    assert.equal(err.code, 'ATTACHMENT_CORRUPT')
  })

  it('combined: missing file propagates coded error', () => {
    reset()
    writePair(ID, { id: ID, name: 'x' }, 'hello')
    fs.rmSync(path.join(DIR, `${ID}.txt`), { force: true })
    let err
    try { att.combined([ID]) } catch (e) { err = e }
    assert.ok(err, 'must throw')
    assert.equal(err.code, 'ATTACHMENT_MISSING')
  })

  it('meta+text happy path still works', () => {
    reset()
    writePair(ID, { id: ID, name: 'doc' }, 'body text')
    assert.equal(att.meta(ID).name, 'doc')
    assert.equal(att.text(ID), 'body text')
    const l = att.load([ID])
    assert.equal(l.length, 1)
    assert.equal(l[0].text, 'body text')
    const c = att.combined([ID])
    assert.equal(c.text, 'body text')
  })

  it('load with multiple ids: first missing aborts with coded error', () => {
    reset()
    writePair(ID, { id: ID, name: 'a' }, 'aaa')
    // ID2 missing entirely
    let err
    try { att.load([ID, ID2]) } catch (e) { err = e }
    assert.ok(err, 'must throw')
    assert.equal(err.code, 'ATTACHMENT_MISSING')
  })
})
