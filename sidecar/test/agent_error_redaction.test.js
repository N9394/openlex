"use strict"
/**
 * G6 slice: agent.js must not leak raw err.message in logs/output fields.
 */
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const path = require('path')
const { safeErrMessage } = require('../src/providers/common')

const SENTINEL = 'SENTINEL_API_KEY_sk-LEAKTEST-99999'

test('safeErrMessage redacts sentinel (agent guard)', () => {
  const out = safeErrMessage(new Error('agent fail ' + SENTINEL))
  assert.ok(!out.includes(SENTINEL))
})

test('agent.js uses safeErrMessage for tool failure log/output', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'agent.js'), 'utf8')
  assert.match(src, /console\.warn\(`\[agent\] tool \$\{toolName\} failed:`\s*,\s*safeErrMessage\(err\)\)/)
  assert.match(src, /output = `\[Delegation failed: \$\{safeErrMessage\(err\)\}\]`/)
  assert.match(src, /stop, err: err \? safeErrMessage\(err\) : ''/)
  // no raw err.message in the output/log lines (condition checks may remain)
  assert.ok(!src.includes("console.warn(`[agent] tool ${toolName} failed:`, err.message)"))
})
