"use strict"
/**
 * Cross-process append lock for the hash chain:
 *  - 2 and 4 concurrent writers must leave one verifiable chain with an exact
 *    entry count (without the lock every measured round forked);
 *  - a SIGKILLed holder's lock is recovered by the next append;
 *  - a live holder is never stolen, and a timeout is a loud error;
 *  - the lock file carries the owner identity the policy relies on.
 *
 *   node --test test/chain_lock.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')
const { once } = require('events')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-chain-lock-'))
const CHAIN = path.join(__dirname, '..', 'src', 'chain.js')
const chain = require(CHAIN)

test.after(() => fs.rmSync(DATA, { recursive: true, force: true }))

// A writer process: wait for a shared start instant (the barrier), then append.
const WRITER = `
const chain = require(process.argv[1])
const [file, n, start] = [process.argv[2], Number(process.argv[3]), Number(process.argv[4])]
const left = start - Date.now()
if (left > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, left)
for (let i = 0; i < n; i++) chain.append(file, { writer: process.pid, i })
`

// A holder process: take the lock, say so, then hold it until killed.
const HOLDER = `
const chain = require(process.argv[1])
chain.withLock(process.argv[2], () => {
  process.stdout.write('locked\\n')
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000)
})
`

function writer(file, n, start) {
  return new Promise((resolve, reject) => {
    const c = spawn(process.execPath, ['-e', WRITER, CHAIN, file, String(n), String(start)], { stdio: 'inherit' })
    c.on('error', reject)
    c.on('exit', (code, sig) => (code === 0 ? resolve() : reject(new Error(`writer exit ${code} ${sig || ''}`))))
  })
}

function holder(file) {
  const c = spawn(process.execPath, ['-e', HOLDER, CHAIN, file])
  return new Promise((resolve, reject) => {
    let out = ''
    c.stdout.on('data', (d) => { out += d; if (out.includes('locked')) resolve(c) })
    c.on('error', reject)
    c.on('exit', (code) => { if (!out.includes('locked')) reject(new Error(`holder exited ${code} before locking`)) })
  })
}

async function kill(c) {
  if (c.exitCode === null && c.signalCode === null) { c.kill('SIGKILL'); await once(c, 'exit') }
}

test('2 and 4 concurrent writers keep one verifiable chain with an exact count', { timeout: 120000 }, async () => {
  for (const [writers, entries, rounds] of [[2, 20, 2], [4, 20, 2]]) {
    for (let r = 0; r < rounds; r++) {
      const file = path.join(DATA, `fork-${writers}-${r}.jsonl`)
      await Promise.all(Array.from({ length: writers }, () => writer(file, entries, Date.now() + 300)))
      const v = chain.verify(file)
      assert.strictEqual(v.ok, true, `writers=${writers} round=${r}: ${v.broken?.why}`)
      assert.strictEqual(v.entries, writers * entries, `writers=${writers} round=${r}`)
    }
  }
})

test('the lock carries owner identity (pid, start, token)', { timeout: 60000 }, async () => {
  const file = path.join(DATA, 'owner.jsonl')
  const c = await holder(file)
  const o = JSON.parse(fs.readFileSync(`${file}.lock`, 'utf8'))
  assert.strictEqual(o.pid, c.pid)
  assert.ok(typeof o.token === 'string' && o.token.length >= 8)
  assert.ok('start' in o)
  await kill(c)
})

test('a SIGKILLed holder is recovered and the chain still verifies', { timeout: 60000 }, async () => {
  const file = path.join(DATA, 'crash.jsonl')
  chain.append(file, { a: 1 })
  const c = await holder(file)
  await kill(c)
  assert.ok(fs.existsSync(`${file}.lock`), 'the killed holder leaves its lock behind')
  chain.append(file, { a: 2 })
  const v = chain.verify(file)
  assert.strictEqual(v.ok, true, v.broken?.why)
  assert.strictEqual(v.entries, 2)
  assert.ok(!fs.existsSync(`${file}.lock`), 'the recovered lock is released')
})

test('a live holder is never stolen and a timeout raises', { timeout: 60000 }, async () => {
  const file = path.join(DATA, 'live.jsonl')
  const c = await holder(file)
  assert.throws(() => chain.withLock(file, () => {}, { timeoutMs: 200 }), /chain lock timeout/)
  assert.throws(() => chain.withLock(file, () => {}, { timeoutMs: 100 }), /chain lock timeout/)
  assert.ok(fs.existsSync(`${file}.lock`), 'a timed-out waiter must not unlink the holder lock')
  await kill(c)
  chain.append(file, { after: true })
  assert.strictEqual(chain.verify(file).ok, true)
})
