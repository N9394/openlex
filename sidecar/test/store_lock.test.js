"use strict"
/**
 * Concurrent writers to one store lose nothing (CW3).
 *
 *   node --test test/store_lock.test.js
 *
 * Two processes share a data directory in real installs (the stdio MCP server
 * and the sidecar, or two sidecars on different ports), and matters/lists/
 * monitors/alerts were read-modify-write without a lock: the census measured
 * 78-91% of records lost with 8 writers. This spawns N real writers through
 * the shipped modules and expects every record; without the lock it loses
 * most of them. A sequential control must keep the same count.
 */

const { test, after } = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')

const DRIVER = path.join(__dirname, 'fixtures', 'store_writer.js')
const CHILDREN = 6
const OPS = 10
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-store-lock-'))
fs.chmodSync(DATA, 0o755) // a real data dir is created under the default umask
process.env.LEXVAULT_DATA_DIR = DATA
process.umask(0o022)

const matters = require('../src/matters')
const lists = require('../src/lists')
const monitors = require('../src/monitors')
const storeLock = require('../src/store_lock')

const file = (rel) => path.join(DATA, rel)
const readJson = (rel) => JSON.parse(fs.readFileSync(file(rel), 'utf8'))

/** Start N drivers on a time barrier; resolves with their exit codes. */
function runWriters(store, extra = '') {
  const start = Date.now() + 400
  const kids = []
  for (let i = 0; i < CHILDREN; i++) {
    kids.push(new Promise((resolve) => {
      const p = spawn(process.execPath, [DRIVER, DATA, store, String(i), String(OPS), String(start), extra], { env: { ...process.env }, stdio: "ignore" })
      p.on('close', (code) => resolve(code))
    }))
  }
  return Promise.all(kids)
}

test('matters: concurrent creates keep every matter', async () => {
  fs.rmSync(file('matters.json'), { force: true })
  const codes = await runWriters('matters')
  assert.deepStrictEqual(codes, Array(CHILDREN).fill(0))
  const d = readJson('matters.json')
  assert.strictEqual(d.matters.length, CHILDREN * OPS)
  assert.strictEqual(new Set(d.matters.map((m) => m.title)).size, CHILDREN * OPS, 'no duplicates')
})

test('lists: concurrent item adds keep every item', async () => {
  fs.rmSync(file('lists'), { recursive: true, force: true })
  const l = lists.create({ title: 'shared' })
  const codes = await runWriters('lists', l.id)
  assert.deepStrictEqual(codes, Array(CHILDREN).fill(0))
  assert.strictEqual(readJson(path.join('lists', `${l.id}.json`)).items.length, CHILDREN * OPS)
})

test('monitors: concurrent creates keep every monitor', async () => {
  fs.rmSync(file('monitors.json'), { force: true })
  const codes = await runWriters('monitors')
  assert.deepStrictEqual(codes, Array(CHILDREN).fill(0))
  assert.strictEqual(readJson('monitors.json').monitors.length, CHILDREN * OPS)
})

test('alerts: two concurrent markRead calls keep every read flag', async () => {
  const seeded = Array.from({ length: 100 }, (_, n) => ({ id: `a${n}`, read: false, at: '2026-12-16T00:00:00Z', title: `t${n}`, monitor: 'm' }))
  fs.writeFileSync(file('monitor-alerts.jsonl'), seeded.map((a) => JSON.stringify(a)).join('\n') + '\n')
  const halves = [seeded.slice(0, 50).map((a) => a.id), seeded.slice(50).map((a) => a.id)]
  const start = Date.now() + 400
  const codes = await Promise.all(halves.map((ids, i) => new Promise((resolve) => {
    const p = spawn(process.execPath, [DRIVER, DATA, 'alerts', String(i), '1', String(start), JSON.stringify(ids)], { env: { ...process.env }, stdio: "ignore" })
    p.on('close', (code) => resolve(code))
  })))
  assert.deepStrictEqual(codes, [0, 0])
  const after = fs.readFileSync(file('monitor-alerts.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.strictEqual(after.length, 100)
  assert.strictEqual(after.filter((a) => a.read).length, 100)
})

test('sequential control: one writer keeps the same count', () => {
  fs.rmSync(file('matters.json'), { force: true })
  for (let j = 0; j < CHILDREN * OPS; j++) matters.create({ title: `seq-${j}` })
  assert.strictEqual(readJson('matters.json').matters.length, CHILDREN * OPS)
})

test('a lock is released after use and names its timeout', () => {
  const target = file('lock-probe.json')
  storeLock.withLock(target, () => assert.ok(fs.existsSync(`${target}.lock`)))
  assert.ok(!fs.existsSync(`${target}.lock`), 'released')
  assert.match(String(storeLock.LOCK_TIMEOUT_MS), /^\d+$/)
})

after(() => fs.rmSync(DATA, { recursive: true, force: true }))
