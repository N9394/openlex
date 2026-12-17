"use strict"
/**
 * win32 branches the Linux suite never executes: the platform is a parameter
 * here, so the Windows arm is reached and asserted on this host. Paths are
 * built with the host's path module - the point is the branch, not Windows
 * path semantics.
 *
 *   node --test test/win32_branches.test.js
 */
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-win32-'))
process.env.LEXVAULT_DATA_DIR = DATA
test.after(() => fs.rmSync(DATA, { recursive: true, force: true }))

const folder = require('../src/folder')
const update = require('../src/update')
const ocr = require('../src/ocr')
const workspace = require('../src/workspace')

test('folder.systemDirs: win32 lists the system folders, darwin/linux do not', () => {
  const win = folder.systemDirs('win32', { SystemRoot: 'D:\\Win', ProgramFiles: 'D:\\PF', ProgramData: 'D:\\PD' }, 'C:\\Users\\x')
  assert.strictEqual(win[0], 'D:\\Win')
  assert.ok(win.includes('D:\\PF'))
  assert.ok(win.includes('D:\\PD'))
  assert.ok(win.includes(path.join('C:\\Users\\x', 'AppData')))
  assert.ok(!folder.systemDirs('linux', {}, '/home/x').some((d) => d.startsWith('D:\\')))
  assert.ok(folder.systemDirs('darwin', {}, '/Users/x').includes('/Applications'))
  assert.ok(folder.systemDirs('linux', {}, '/home/x').includes('/etc'))
})

test('folder.caseInsensitive: win32 and darwin compare without case unless overridden', () => {
  assert.strictEqual(folder.caseInsensitive('win32'), true)
  assert.strictEqual(folder.caseInsensitive('darwin'), true)
  assert.strictEqual(folder.caseInsensitive('linux'), false)
  assert.strictEqual(folder.caseInsensitive('win32', { OPENLEX_CASE_SENSITIVE: '1' }), false)
})

test('update.platformKey and tarPath: win32 picks the platform and the system bsdtar', () => {
  assert.strictEqual(update.platformKey('win32'), 'win')
  assert.strictEqual(update.platformKey('darwin'), 'mac')
  assert.strictEqual(update.platformKey('linux'), 'linux')
  assert.strictEqual(update.tarPath('win32', { SystemRoot: 'D:\\Win' }), path.join('D:\\Win', 'System32', 'tar.exe'))
  assert.strictEqual(update.tarPath('linux', {}), '/usr/bin/tar')
})

test('ocr.backend: win32 uses the Windows OCR, darwin Vision, without shelling out', () => {
  const prev = process.env.OPENLEX_OCR
  delete process.env.OPENLEX_OCR
  try {
    assert.strictEqual(ocr.backend('win32'), 'windows')
    assert.strictEqual(ocr.backend('darwin'), 'vision')
  } finally {
    if (prev !== undefined) process.env.OPENLEX_OCR = prev
  }
})

test('workspace.defaultBase: win32 uses USERPROFILE, posix uses the home folder', () => {
  const win = workspace.defaultBase('win32', { USERPROFILE: 'C:\\Users\\x' }, '/home/x')
  assert.strictEqual(win, path.join('C:\\Users\\x', 'LexVault'))
  assert.notStrictEqual(win, path.join('/home/x', 'LexVault'))
  assert.strictEqual(workspace.defaultBase('linux', {}, '/home/x'), path.join('/home/x', 'LexVault'))
  assert.strictEqual(workspace.defaultBase('win32', { OPENLEX_WORKSPACE: '/tmp/ws' }, 'C:\\Users\\x'), path.resolve('/tmp/ws'))
})
