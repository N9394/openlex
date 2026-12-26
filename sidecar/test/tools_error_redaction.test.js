"use strict"
/**
 * G4: tools.js must not leak raw err.message in tool error outputs.
 * Planted-sentinel capture for representative tool paths.
 *
 *   node --test sidecar/test/tools_error_redaction.test.js
 */

const test = require('node:test')
const assert = require('assert')

const { safeErrMessage } = require('../src/providers/common')
const SENTINEL = 'SENTINEL_API_KEY_sk-LEAKTEST-99999'

function withMock(id, exports, fn) {
  const p = require.resolve(id)
  const prev = require.cache[p]
  require.cache[p] = { id: p, filename: p, loaded: true, exports }
  return Promise.resolve().then(fn).finally(() => {
    if (prev) require.cache[p] = prev
    else delete require.cache[p]
  })
}

test('safeErrMessage redacts sentinel (G4 guard)', () => {
  const out = safeErrMessage(new Error('boom ' + SENTINEL))
  assert.ok(!out.includes(SENTINEL))
  assert.ok(!out.includes('LEAKTEST'))
})

test('search_firm_library redacts sentinel-bearing error', async () => {
  const { dispatch } = require('../src/tools')
  await withMock('../src/library.js', {
    status: () => ({ files: 1 }),
    search: async () => { throw new Error('lib fail ' + SENTINEL) }
  }, async () => {
    const r = await dispatch({}, 'search_firm_library', { query: 'contract' })
    assert.ok(!String(r.output).includes(SENTINEL), r.output)
    assert.match(String(r.output), /FIRM LIBRARY ERROR:/)
  })
})

test('download_to_matter redacts sentinel-bearing guard error', async () => {
  const { dispatch } = require('../src/tools')
  await withMock('../src/web/guard.js', {
    assertPublicUrl: async () => { throw new Error('guard fail ' + SENTINEL) }
  }, async () => {
    const r = await dispatch({}, 'download_to_matter', { url: 'https://example.com/x' })
    assert.ok(!String(r.output).includes(SENTINEL), r.output)
    assert.match(String(r.output), /^ERROR:/)
  })
})

test('run_bash redacts sentinel-bearing error', async () => {
  const { dispatch } = require('../src/tools')
  await withMock('../src/workspace.js', {
    runBash: async () => { throw new Error('exec fail ' + SENTINEL) }
  }, async () => {
    const r = await dispatch({}, 'run_bash', { command: 'echo hi' })
    assert.ok(!String(r.output).includes(SENTINEL), r.output)
    assert.match(String(r.output), /^ERROR:/)
  })
})

test('write_file redacts sentinel-bearing error but preserves config hint', async () => {
  const { dispatch } = require('../src/tools')
  await withMock('../src/folder.js', {
    write: () => { const e = new Error('configuration missing ' + SENTINEL); throw e }
  }, async () => {
    const r = await dispatch({}, 'write_file', { path: 'x.txt', content: 'y' })
    assert.ok(!String(r.output).includes(SENTINEL), r.output)
    assert.match(String(r.output), /Save your output in a matter folder instead/)
  })
})

test('web_fetch redacts sentinel-bearing browser error', async () => {
  const { dispatch } = require('../src/tools')
  await withMock('../src/web/guard.js', {
    assertPublicUrl: async (u) => new URL(u),
    checkWeb: () => null,
    webHook: async () => null
  }, async () => {
    await withMock('../src/web/browser.js', {
      text: async () => { throw new Error('browser fail ' + SENTINEL) }
    }, async () => {
      const r = await dispatch({}, 'web_fetch', { url: 'https://example.com' })
      assert.ok(!String(r.output).includes(SENTINEL), r.output)
      assert.match(String(r.output), /BROWSER ERROR:/)
    })
  })
})
