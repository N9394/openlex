"use strict"
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const path = require('path')

const SRC = path.join(__dirname, '..', 'src', 'batch.js')
const src = fs.readFileSync(SRC, 'utf8')

test('batch.js: no raw err.message leaks to outputs/logs/state (control-flow checks allowed)', () => {
  const lines = src.split('\n')
  const leaks = []
  lines.forEach((line, i) => {
    if (!line.includes('err.message')) return
    // Allowed: control-flow checks only
    if (/\/no text layer\/i\.test\(err\.message\)/.test(line)) return
    if (/\/data policy\/i\.test\(err\.message\)/.test(line)) return
    leaks.push(`${i + 1}: ${line.trim()}`)
  })
  assert.deepStrictEqual(leaks, [], 'raw err.message leaks found:\n' + leaks.join('\n'))
})

test('batch.js: uses safeErrMessage for error surfaces', () => {
  assert.match(src, /require\(['"]\.\/providers\/common['"]\)/)
  assert.match(src, /safeErrMessage\(err\)/)
  // ensure the three response paths are redacted
  assert.match(src, /error: safeErrMessage\(err\), confirm: true/)
  assert.match(src, /error: safeErrMessage\(err\), code: 'CHECK_NEEDED'/)
  assert.match(src, /return \{ status: 400, json: \{ error: safeErrMessage\(err\) \} \}/)
})
