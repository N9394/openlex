'use strict'
/**
 * Direct unit tests for limits.js (file size guard).
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

function L() { return require('../src/limits') }

test('DEFAULT_MB is 100', () => {
  assert.equal(L().DEFAULT_MB, 100)
})

test('sizeText formats bytes/KB/MB', () => {
  const { sizeText } = L()
  assert.equal(sizeText(500), '500 bytes')
  assert.equal(sizeText(2048), '2 KB')
  assert.match(sizeText(2 * 1024 * 1024), /2\.0 MB/)
})

test('checkSize throws FILE_TOO_LARGE above limit', () => {
  const { checkSize } = L()
  let thrown = null
  try { checkSize('big.pdf', 200 * 1024 * 1024) } catch (e) { thrown = e }
  assert.ok(thrown, 'should throw')
  assert.equal(thrown.code, 'FILE_TOO_LARGE')
  assert.match(thrown.message, /big\.pdf/)
})

test('checkSize allows files at or under limit', () => {
  const { checkSize } = L()
  assert.doesNotThrow(() => checkSize('small.txt', 1024))
})

test('maxFileMB honours env override', () => {
  const prev = process.env.OPENLEX_MAX_FILE_MB
  process.env.OPENLEX_MAX_FILE_MB = '42'
  // clear cache
  for (const k of Object.keys(require.cache)) {
    if (k.includes('/sidecar/src/limits.js') || k.includes('/sidecar/src/agent-config.js')) delete require.cache[k]
  }
  const { maxFileMB, maxFileBytes } = require('../src/limits')
  assert.equal(maxFileMB(), 42)
  assert.equal(maxFileBytes(), 42 * 1024 * 1024)
  if (prev === undefined) delete process.env.OPENLEX_MAX_FILE_MB
  else process.env.OPENLEX_MAX_FILE_MB = prev
})

test('tooLargeMessage includes name, size and limit', () => {
  const { tooLargeMessage } = L()
  const m = tooLargeMessage('doc.pdf', 200 * 1024 * 1024)
  assert.match(m, /doc\.pdf/)
  assert.match(m, /MB/)
  assert.match(m, /Split it/)
})
