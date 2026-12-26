"use strict"
/**
 * Calendar integration (src/calendar.js) — provider config persistence,
 * the openICS guard (only .ics files can be opened) and the sync gating.
 * Platform-specific branches (Apple Calendar, Outlook COM) are skipped
 * where the runner has no such platform.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

function loadCalendar(dataDir) {
  const saved = process.env.LEXVAULT_DATA_DIR
  process.env.LEXVAULT_DATA_DIR = dataDir
  // agent-config.js (and config.js) resolve DATA_DIR at require time.
  for (const k of Object.keys(require.cache)) {
    if (k.endsWith(path.join('src', 'config.js')) || k.endsWith(path.join('src', 'agent-config.js')) || k.endsWith(path.join('src', 'calendar.js'))) delete require.cache[k]
  }
  const mod = require('../src/calendar')
  if (saved === undefined) delete process.env.LEXVAULT_DATA_DIR
  else process.env.LEXVAULT_DATA_DIR = saved
  return mod
}

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-calendar-'))
}

test('providerConfig defaults to disabled/auto', () => {
  const cal = loadCalendar(makeTempDir())
  assert.deepEqual(cal.providerConfig(), { enabled: false, provider: 'auto' })
})

test('setProviderConfig: enabling persists to agent-config.json', () => {
  const dir = makeTempDir()
  const cal = loadCalendar(dir)
  cal.setProviderConfig({ enabled: true, provider: 'apple' })
  assert.deepEqual(cal.providerConfig(), { enabled: true, provider: 'apple' })
  assert.ok(fs.existsSync(path.join(dir, 'agent-config.json')))
})

test('openICS: rejects non-.ics files', async () => {
  const cal = loadCalendar(makeTempDir())
  await assert.rejects(cal.openICS('/tmp/notes.txt'), /only \.ics calendar files/)
})

test('sync: disabled by default', async () => {
  const cal = loadCalendar(makeTempDir())
  const msg = await cal.sync([], 'matter1')
  assert.match(msg, /calendar integration disabled/)
})

test('sync: enabled but no dated deadlines', async () => {
  const cal = loadCalendar(makeTempDir())
  cal.setProviderConfig({ enabled: true, provider: 'apple' })
  const msg = await cal.sync([], 'matter1')
  assert.match(msg, /no dated deadlines found/)
})

test('sync: dated deadlines, provider not reachable outside macOS', async (t) => {
  if (process.platform === 'darwin') return t.skip('needs Apple Calendar')
  const cal = loadCalendar(makeTempDir())
  cal.setProviderConfig({ enabled: true, provider: 'apple' })
  const msg = await cal.sync([{ date: '2026-01-01', summary: 'Contract' }], 'matter1')
  assert.match(msg, /could not reach Apple Calendar/)
})

test('addToOutlookWindows: no-op outside Windows', async (t) => {
  if (process.platform === 'win32') return t.skip('needs Windows COM')
  const cal = loadCalendar(makeTempDir())
  const ok = await cal.addToOutlookWindows([{ date: '2026-01-01', summary: 'Contract' }])
  assert.equal(ok, false)
})
