"use strict"
/**
 * Concurrent policy setRule writers must not lose rules (P25).
 *
 *   node --test test/policy_concurrency.test.js
 *
 * Two processes share a data directory; policy.load()+save() is a
 * read-modify-write. Without the per-store lock, concurrent writers drop
 * each other's rules. With the lock, all rules survive.
 */

const { test, after } = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')

const DRIVER = path.join(__dirname, 'fixtures', 'policy_writer.js')
const CHILDREN = 6
const OPS = 10
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-policy-conc-'))
fs.chmodSync(DATA, 0o755)
process.env.LEXVAULT_DATA_DIR = DATA
process.umask(0o022)

const policy = require('../src/policy')

const file = (rel) => path.join(DATA, rel)
const readJson = (rel) => JSON.parse(fs.readFileSync(file(rel), 'utf8'))

function runWriters() {
  const start = Date.now() + 400
  const kids = []
  for (let i = 0; i < CHILDREN; i++) {
    kids.push(new Promise((resolve) => {
      const p = spawn(process.execPath, [DRIVER, DATA, String(i), String(OPS), String(start)], { env: { ...process.env }, stdio: 'ignore' })
      p.on('close', (code) => resolve(code))
    }))
  }
  return Promise.all(kids)
}

test('policy: concurrent setRule keeps every rule', async () => {
  fs.mkdirSync(DATA, { recursive: true })
  fs.writeFileSync(file('policy.json'), JSON.stringify({ default: { mode: 'local-only' }, matters: {} }, null, 2))
  const codes = await runWriters()
  assert.deepStrictEqual(codes, Array(CHILDREN).fill(0))
  const p = readJson('policy.json')
  const expected = CHILDREN * OPS
  assert.strictEqual(Object.keys(p.matters).length, expected, `expected ${expected} rules, got ${Object.keys(p.matters).length}`)
  for (let i = 0; i < CHILDREN; i++) {
    for (let j = 0; j < OPS; j++) {
      const id = `m_w${i}_${j}`
      assert.ok(p.matters[id], `missing rule for ${id}`)
      assert.strictEqual(p.matters[id].mode, 'local-only')
    }
  }
})

test('policy: sequential control keeps the same count', () => {
  fs.writeFileSync(file('policy.json'), JSON.stringify({ default: { mode: 'local-only' }, matters: {} }, null, 2))
  for (let i = 0; i < CHILDREN; i++) {
    for (let j = 0; j < OPS; j++) {
      policy.setRule(`m_seq_${i}_${j}`, { mode: 'local-only' })
    }
  }
  const p = readJson('policy.json')
  assert.strictEqual(Object.keys(p.matters).length, CHILDREN * OPS)
})

after(() => fs.rmSync(DATA, { recursive: true, force: true }))
