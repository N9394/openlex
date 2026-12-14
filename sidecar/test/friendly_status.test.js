"use strict"
/**
 * F1 (3513f2adbd13): when the engine is not running, `openlex status` should
 * tell a CLI user the actionable next step (run `openlex serve`), not only
 * "Restart this app". Offline; no engine started.
 */
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

test('openlex status (no engine, clean HOME) surfaces the serve hint', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-f1-'))
  try {
    const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'openlex.js'), 'status'], {
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        LEXVAULT_DATA_DIR: path.join(home, '.openlex'),
        OPENLEX_DATA_DIR: path.join(home, '.openlex'),
        LEXVAULT_SIDECAR_PORT: '19999',
      },
      encoding: 'utf8',
      timeout: 15000,
    })
    const out = `${r.stdout || ''}\n${r.stderr || ''}`
    assert.notStrictEqual(r.status, 0, out)
    assert.match(out, /openlex serve/i, out)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})
