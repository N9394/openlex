"use strict"
/**
 * monitor-alerts.jsonl must be bounded (same pattern as sessions): no
 * unbounded growth. Newest alerts are kept; markRead preserves the bound.
 *
 *   node --test test/monitor_alerts_bound.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const MOD = path.join(__dirname, '..', 'src', 'monitors.js')

function run(snippet) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ol-alerts-'))
  try {
    const code = `
      const m = require(${JSON.stringify(MOD)});
      ${snippet}
    `
    const r = spawnSync(process.execPath, ['-e', code], {
      env: { ...process.env, LEXVAULT_DATA_DIR: dir },
      encoding: 'utf8',
      timeout: 30000,
    })
    if (r.status !== 0) {
      const err = (r.stderr || r.stdout || '').trim()
      throw new Error(`snippet failed (status ${r.status}): ${err}`)
    }
    return { dir, out: (r.stdout || '').trim() }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

test('trimAlerts caps to MAX_ALERTS keeping newest', () => {
  const { trimAlerts, MAX_ALERTS } = require(MOD)
  assert.strictEqual(typeof MAX_ALERTS, 'number')
  assert.ok(MAX_ALERTS > 0 && MAX_ALERTS <= 5000, 'MAX_ALERTS must be a sane bound')
  const list = Array.from({ length: MAX_ALERTS + 25 }, (_, i) => ({ id: i }))
  const trimmed = trimAlerts(list)
  assert.strictEqual(trimmed.length, MAX_ALERTS)
  assert.strictEqual(trimmed[0].id, 25, 'oldest alerts dropped')
  assert.strictEqual(trimmed[trimmed.length - 1].id, MAX_ALERTS + 24, 'newest kept')
  // under cap: unchanged
  const small = [{ id: 1 }, { id: 2 }]
  assert.deepStrictEqual(trimAlerts(small), small)
})

test('appendAlerts bounds monitor-alerts.jsonl (no unbounded growth)', () => {
  const r = run(`
    const N = m.MAX_ALERTS + 50;
    for (let i = 0; i < N; i++) m.appendAlerts([{ id: 'a' + i, at: new Date().toISOString(), read: false }]);
    const all = m.readAlerts();
    console.log(JSON.stringify({ len: all.length, first: all[0].id, last: all[all.length - 1].id, max: m.MAX_ALERTS }));
  `)
  const got = JSON.parse(r.out)
  assert.strictEqual(got.len, got.max, 'file must be trimmed to MAX_ALERTS')
  assert.strictEqual(got.first, 'a50', 'oldest overflow alerts dropped')
  assert.strictEqual(got.last, 'a' + (got.max + 49), 'newest alert kept')
})

test('markRead preserves the bound and marks alerts read', () => {
  const r = run(`
    const N = m.MAX_ALERTS + 10;
    for (let i = 0; i < N; i++) m.appendAlerts([{ id: 'm' + i, at: new Date().toISOString(), read: false }]);
    // mark the newest one read
    const before = m.readAlerts();
    const newest = before[before.length - 1].id;
    const unread = m.markRead([newest]);
    const after = m.readAlerts();
    const marked = after.find(a => a.id === newest);
    console.log(JSON.stringify({ len: after.length, max: m.MAX_ALERTS, markedRead: marked && marked.read, unread }));
  `)
  const got = JSON.parse(r.out)
  assert.strictEqual(got.len, got.max, 'markRead must keep file bounded')
  assert.strictEqual(got.markedRead, true, 'target alert marked read')
  assert.strictEqual(got.unread, got.max - 1, 'unread count reflects the one marked read')
})
