"use strict"
/**
 * Item132: the per-matter activity record is metadata-only (activity.js
 * header), so its persisted `error` field must never carry raw error
 * message text — provider error bodies embed body slices (and absolute
 * paths) in err.message. The sink labels errors (HTTP status / short
 * code token / Error) instead of clipping the message, mirroring the
 * turndump boundedErr precedent (item64) at sink level so every
 * server.js `rec.finish({ error: err.message })` caller is covered.
 *
 *   node --test test/activity_error_label.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-activity-err-'))
process.env.LEXVAULT_DATA_DIR = DATA

const activity = require('../src/activity')

test.after(() => fs.rmSync(DATA, { recursive: true, force: true }))

const fileText = () => fs.readFileSync(path.join(activity.DIR, 'm_err132.jsonl'), 'utf8')

test('activity error label: finish() canary message -> HTTP status only, canary absent from file', () => {
  const rec = activity.start({ matterId: 'm_err132' })
  const r = rec.finish({ error: 'provider-x → HTTP 500: {"detail":"CANARY132ACT"} at /home/user/secret.txt' })
  assert.strictEqual(r.result, 'failed')
  assert.strictEqual(r.error, 'HTTP 500')
  assert.ok(!fileText().includes('CANARY132ACT'), 'canary must not reach the activity file')
  assert.ok(!fileText().includes('/home/user'), 'absolute path must not reach the activity file')
})

test('activity error label: error object with .status -> HTTP n, message canary absent', () => {
  const rec = activity.start({ matterId: 'm_err132' })
  const err = new Error('upstream blew up CANARY132OBJ in /srv/data')
  err.status = 503
  const r = rec.finish({ error: err })
  assert.strictEqual(r.result, 'failed')
  assert.strictEqual(r.error, 'HTTP 503')
  assert.ok(!fileText().includes('CANARY132OBJ'), 'canary must not reach the activity file')
})

test('activity error label: error object with short .code -> code passthrough', () => {
  const rec = activity.start({ matterId: 'm_err132' })
  const err = new Error('monthly budget exhausted CANARY132CODE')
  err.code = 'SPEND_CAP'
  const r = rec.finish({ error: err })
  assert.strictEqual(r.error, 'SPEND_CAP')
  assert.ok(!fileText().includes('CANARY132CODE'), 'canary must not reach the activity file')
})

test('activity error label: see() error-event message never persists verbatim', () => {
  const rec = activity.start({ matterId: 'm_err132' })
  rec.see({ type: 'error', message: 'CANARY132EVT exploded while reading /home/user/secret.txt' })
  const r = rec.finish({})
  assert.strictEqual(r.result, 'failed')
  assert.strictEqual(r.error, 'Error')
  assert.ok(!fileText().includes('CANARY132EVT'), 'canary must not reach the activity file')
})

test('activity error label: empty-label truthy errors still record failed/Error', () => {
  const a = activity.start({ matterId: 'm_err132' })
  const ra = a.finish({ error: new Error('') })
  assert.strictEqual(ra.result, 'failed')
  assert.strictEqual(ra.error, 'Error')

  const b = activity.start({ matterId: 'm_err132' })
  const rb = b.finish({ error: '   ' })
  assert.strictEqual(rb.result, 'failed')
  assert.strictEqual(rb.error, 'Error')
})

test('activity error label: HTTP status recoverable only from an `HTTP n:` shape, not body text', () => {
  const rec = activity.start({ matterId: 'm_err132' })
  const r = rec.finish({ error: 'failed after HTTP 200 cache lookup CANARY132RED then HTTP 503: upstream down' })
  assert.strictEqual(r.error, 'HTTP 503')
  assert.ok(!fileText().includes('CANARY132RED'), 'canary must not reach the activity file')
})

test('activity error label: write-failed warn carries the label, not the fs path', () => {
  // Force chain.append to fail: the record path for this matter is a directory.
  fs.mkdirSync(path.join(activity.DIR, 'm_warn132.jsonl'), { recursive: true })
  const seen = []
  const origWarn = console.warn
  console.warn = (...args) => seen.push(args.join(' '))
  try {
    const rec = activity.start({ matterId: 'm_warn132' })
    assert.strictEqual(rec.finish({ error: 'ECONNREFUSED' }), null)
  } finally {
    console.warn = origWarn
  }
  assert.strictEqual(seen.length, 1)
  assert.ok(seen[0].startsWith('[activity] write failed:'))
  assert.ok(!seen[0].includes(DATA), 'warn must not carry the absolute data path')
  assert.ok(!seen[0].includes('CANARY'), 'warn must not carry raw message text')
})

test('activity error label: benign short code and healthy records unchanged', () => {
  const failed = activity.start({ matterId: 'm_err132' })
  const fr = failed.finish({ error: 'ECONNREFUSED' })
  assert.strictEqual(fr.error, 'ECONNREFUSED')
  assert.strictEqual(fr.result, 'failed')
  assert.ok(fileText().includes('ECONNREFUSED'), 'benign code is persisted as-is')

  const ok = activity.start({ matterId: 'm_err132' })
  const or_ = ok.finish({})
  assert.strictEqual(or_.result, 'done')
  assert.ok(!('error' in or_), 'healthy record carries no error field')
})
