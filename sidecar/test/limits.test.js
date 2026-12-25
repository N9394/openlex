"use strict"
/**
 * File size rules (src/limits.js) — one limit for every window: the
 * default is 100 MB, overridable by OPENLEX_MAX_FILE_MB, and
 * checkSize/tooLargeMessage/sizeText implement the same rule.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

function loadLimits(dataDir) {
  const saved = process.env.LEXVAULT_DATA_DIR
  process.env.LEXVAULT_DATA_DIR = dataDir
  // config.js (and the modules that require it) resolve DATA_DIR at
  // require time, so clear their cache entries.
  for (const k of Object.keys(require.cache)) {
    if (k.endsWith(path.join('src', 'config.js')) || k.endsWith(path.join('src', 'agent-config.js')) || k.endsWith(path.join('src', 'limits.js'))) delete require.cache[k]
  }
  const mod = require('../src/limits')
  if (saved === undefined) delete process.env.LEXVAULT_DATA_DIR
  else process.env.LEXVAULT_DATA_DIR = saved
  return mod
}

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-limits-'))
}

test('default: one limit of 100 MB for every window', () => {
  const { DEFAULT_MB, maxFileMB, maxFileBytes } = loadLimits(makeTempDir())
  assert.equal(DEFAULT_MB, 100)
  assert.equal(maxFileMB(), 100)
  assert.equal(maxFileBytes(), 100 * 1024 * 1024)
})

test('OPENLEX_MAX_FILE_MB overrides the default', () => {
  const saved = process.env.OPENLEX_MAX_FILE_MB
  process.env.OPENLEX_MAX_FILE_MB = '5'
  try {
    const { maxFileMB, maxFileBytes } = loadLimits(makeTempDir())
    assert.equal(maxFileMB(), 5)
    assert.equal(maxFileBytes(), 5 * 1024 * 1024)
  } finally {
    if (saved === undefined) delete process.env.OPENLEX_MAX_FILE_MB
    else process.env.OPENLEX_MAX_FILE_MB = saved
  }
})

test('checkSize: files above the limit throw FILE_TOO_LARGE, below it passes', () => {
  const { maxFileBytes, checkSize } = loadLimits(makeTempDir())
  assert.doesNotThrow(() => checkSize('notes.txt', 1024))
  assert.doesNotThrow(() => checkSize('notes.txt', maxFileBytes()))
  assert.throws(() => checkSize('notes.txt', maxFileBytes() + 1), (e) => e.code === 'FILE_TOO_LARGE')
})

test('sizeText: bytes, KB and MB', () => {
  const { sizeText } = loadLimits(makeTempDir())
  assert.equal(sizeText(0), '0 bytes')
  assert.equal(sizeText(2048), '2 KB')
  assert.equal(sizeText(1024), '1 KB')
  assert.equal(sizeText(2 * 1024 * 1024), '2.0 MB')
  assert.equal(sizeText(11 * 1024 * 1024), '11 MB')
})

test('tooLargeMessage: names the file and the limit', () => {
  const { tooLargeMessage, maxFileMB } = loadLimits(makeTempDir())
  const msg = tooLargeMessage('big.pdf', 5 * 1024 * 1024)
  assert.match(msg, /big\.pdf/)
  assert.match(msg, new RegExp(`up to ${maxFileMB()} MB`))
})
