"use strict"
/**
 * G6 slice: connector errors must not leak raw secrets in details/audit/output.
 */
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const path = require('path')

const { SourceError } = require('../src/connectors/http')
const { safeErrMessage } = require('../src/providers/common')
const SENTINEL = 'SENTINEL_API_KEY_sk-LEAKTEST-99999'

test('SourceError redacts sentinel in detail', () => {
  const err = new SourceError('Service down', 'down', 'upstream ' + SENTINEL)
  assert.ok(!err.message.includes(SENTINEL), err.message)
  assert.ok(!err.message.includes('LEAKTEST'), err.message)
  assert.match(err.message, /Service down/)
  assert.strictEqual(err.plain, 'Service down')
  assert.strictEqual(err.code, 'down')
})

test('connectors/index.js has no raw err.message', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'connectors', 'index.js'), 'utf8')
  assert.ok(!src.includes('err.message'), 'raw err.message remains in connectors/index.js')
})

test('safeErrMessage redacts sentinel (connector guard)', () => {
  const out = safeErrMessage(new Error('x ' + SENTINEL))
  assert.ok(!out.includes(SENTINEL))
})
