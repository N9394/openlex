"use strict"
/**
 * G5: mcp server/client must not leak raw err.message.
 * Planted-sentinel tests for MCP error surfaces.
 *
 *   node --test sidecar/test/mcp_error_redaction.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-mcp-redaction-'))
process.env.LEXVAULT_DATA_DIR = DATA

const { safeErrMessage } = require('../src/providers/common')
const policy = require('../src/policy')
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

test.after(() => {
  try { policy.setRule(null, { mode: 'local-only' }) } catch {}
  try { fs.rmSync(DATA, { recursive: true, force: true }) } catch {}
})

test('safeErrMessage redacts sentinel (G5 guard)', () => {
  const out = safeErrMessage(new Error('mcp fail ' + SENTINEL))
  assert.ok(!out.includes(SENTINEL))
  assert.ok(!out.includes('LEAKTEST'))
})

test('mcp/server.js has no raw err.message', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'mcp', 'server.js'), 'utf8')
  assert.ok(!src.includes('err.message'), 'raw err.message remains in mcp/server.js')
})

test('mcp/client.js has no raw err.message', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'mcp', 'client.js'), 'utf8')
  assert.ok(!src.includes('err.message'), 'raw err.message remains in mcp/client.js')
})

test('mcp server handle() redacts sentinel in tool error (search_eu_law)', async () => {
  policy.setRule(null, { mode: 'allow-list', providers: ['web'] })
  const { handle } = require('../src/mcp/server')
  await withMock('../src/web/eurlex.js', {
    search: async () => { throw new Error('eurlex upstream ' + SENTINEL) }
  }, async () => {
    const r = await handle({ id: 1, method: 'tools/call', params: { name: 'openlex_search_eu_law', arguments: { query: 'gdpr' } } })
    const text = JSON.stringify(r)
    assert.ok(!text.includes(SENTINEL), text)
    assert.match(text, /EUR-Lex error:/)
  })
})

test('mcp server handle() redacts sentinel in tool error (get_eu_law)', async () => {
  policy.setRule(null, { mode: 'allow-list', providers: ['web'] })
  const { handle } = require('../src/mcp/server')
  await withMock('../src/web/eurlex.js', {
    text: async () => { throw new Error('eurlex detail ' + SENTINEL) }
  }, async () => {
    const r = await handle({ id: 2, method: 'tools/call', params: { name: 'openlex_get_eu_law', arguments: { celex: '32016R0679' } } })
    const text = JSON.stringify(r)
    assert.ok(!text.includes(SENTINEL), text)
    assert.match(text, /EUR-Lex error:/)
  })
})
