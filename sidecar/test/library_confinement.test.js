"use strict"
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-libconf-'))
process.env.LEXVAULT_DATA_DIR = DATA

test('library.addFolder rejects system, broad and data-dir roots', () => {
  const lib = require('../src/library')
  const folder = require('../src/folder')
  // system folder (platform-appropriate: /etc does not exist on Windows)
  const sysDir = process.platform === 'win32' ? (process.env.SystemRoot || 'C:\\Windows') : '/etc'
  assert.throws(() => lib.addFolder(sysDir, ''), /system folder/i)
  const sysSub = path.join(sysDir, process.platform === 'win32' ? 'System32' : 'ssl')
  if (fs.existsSync(sysSub)) assert.throws(() => lib.addFolder(sysSub, ''), /system folder/i)
  // broad: home + root
  assert.throws(() => lib.addFolder(os.homedir(), ''), /home folder|broad|whole/i)
  assert.throws(() => lib.addFolder(path.parse(os.homedir()).root, ''), /whole computer|root/i)
  // data-dir root
  assert.throws(() => lib.addFolder(DATA, ''), /data folder/i)
  // a dedicated folder registers
  const valid = path.join(os.tmpdir(), `libvalid-${Date.now()}`)
  fs.mkdirSync(valid, { recursive: true })
  const r = lib.addFolder(valid, '')
  assert.equal(r, valid)
  fs.rmSync(valid, { recursive: true, force: true })
})

test('library.addFolder rejects non-string/empty input', () => {
  const lib = require('../src/library')
  assert.throws(() => lib.addFolder(null, ''), /not a valid folder/i)
  assert.throws(() => lib.addFolder('', ''), /not a valid folder/i)
})
