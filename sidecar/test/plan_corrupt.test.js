"use strict"
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-plan-'))
process.env.LEXVAULT_DATA_DIR = DATA

const plan = require('../src/plan')

const fileFor = (id) => path.join(DATA, 'plans', `${id}.json`)
const seed = (id) => {
  fs.mkdirSync(path.join(DATA, 'plans'), { recursive: true })
  const p = { id, goal: 'g', status: 'proposed', steps: [], matterId: null, updatedAt: new Date().toISOString() }
  fs.writeFileSync(fileFor(id), JSON.stringify(p, null, 2))
  return p
}

test('ENOENT: get throws "no plan", list returns []', () => {
  assert.throws(() => plan.get('missing'), /no plan "missing"/)
  assert.deepStrictEqual(plan.list(), [])
})

test('seed plan then corrupt: update() throws PLAN_CORRUPT and keeps backup', () => {
  seed('p1')
  const good = fs.readFileSync(fileFor('p1'), 'utf8')
  fs.writeFileSync(fileFor('p1'), good.slice(0, Math.floor(good.length / 2)))
  assert.throws(() => plan.update('p1', { goal: 'changed' }), (e) => e.code === 'PLAN_CORRUPT')
  assert.strictEqual(fs.readFileSync(fileFor('p1'), 'utf8'), good.slice(0, Math.floor(good.length / 2)))
  const backups = fs.readdirSync(path.join(DATA, 'plans')).filter((x) => x.includes('p1.json.corrupt-'))
  assert.ok(backups.length >= 1)
  fs.writeFileSync(fileFor('p1'), good)
  const p = plan.get('p1')
  assert.strictEqual(p.goal, 'g')
})

test('garbage: get() throws PLAN_CORRUPT', () => {
  seed('p2')
  const good = fs.readFileSync(fileFor('p2'), 'utf8')
  fs.writeFileSync(fileFor('p2'), '{not json')
  assert.throws(() => plan.get('p2'), (e) => e.code === 'PLAN_CORRUPT')
  fs.writeFileSync(fileFor('p2'), good)
})

test('empty file: list() throws PLAN_CORRUPT', () => {
  seed('p3')
  const good = fs.readFileSync(fileFor('p3'), 'utf8')
  fs.writeFileSync(fileFor('p3'), '')
  assert.throws(() => plan.list(), (e) => e.code === 'PLAN_CORRUPT')
  fs.writeFileSync(fileFor('p3'), good)
})

test.after(() => { fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }) })
