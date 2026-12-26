"use strict"
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const chain = require('../src/chain')

test('append creates new chain dir/file with owner-only modes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-chain-'))
  try {
    const file = path.join(dir, 'audit', 'llm-calls.jsonl')
    chain.append(file, { ts: new Date().toISOString(), kind: 'test' })
    // Windows has no POSIX modes (user-profile ACLs instead), so the mode is
    // asserted only where the process can actually request it.
    if (process.platform !== 'win32') {
      const dirMode = fs.statSync(path.dirname(file)).mode & 0o777
      const fileMode = fs.statSync(file).mode & 0o777
      assert.strictEqual(dirMode, 0o700)
      assert.strictEqual(fileMode, 0o600)
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('append preserves existing file permissions (no chmod on existing file)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-chain-'))
  try {
    const auditDir = path.join(dir, 'audit')
    fs.mkdirSync(auditDir, { recursive: true, mode: 0o755 })
    const file = path.join(auditDir, 'llm-calls.jsonl')
    // Pre-create with permissive mode to simulate existing operator-managed file.
    fs.writeFileSync(file, '', { mode: 0o644 })
    fs.chmodSync(file, 0o644)
    const before = fs.statSync(file).mode & 0o777
    chain.append(file, { ts: new Date().toISOString(), kind: 'test' })
    const after = fs.statSync(file).mode & 0o777
    if (process.platform !== 'win32') {
      assert.strictEqual(before, 0o644)
      assert.strictEqual(after, 0o644, 'existing file mode must not be changed by append')
    }
    // Content is still valid chained JSONL.
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n')
    assert.strictEqual(lines.length, 1)
    const entry = JSON.parse(lines[0])
    assert.strictEqual(entry.kind, 'test')
    assert.ok(Object.prototype.hasOwnProperty.call(entry, 'prev'))
    assert.ok(entry.h)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
