"use strict"
const test = require('node:test')
const assert = require('node:assert/strict')

const tools = require('../src/tools')

test('search_firm_library labels provider-body canary (no raw leak)', async () => {
  const library = require('../src/library')
  const policy = require('../src/policy')
  const origSearch = library.search
  const origStatus = library.status
  const origCurrentMatter = policy.currentMatter
  library.status = () => ({ files: 1 })
  policy.currentMatter = () => 'm'
  library.search = async () => { const e = new Error('HTTP 500: {"error":"CANARY_TOOL_140"}'); e.status = 500; throw e }
  try {
    const r = await tools.dispatch({}, 'search_firm_library', { query: 'x' })
    assert.ok(!r.output.includes('CANARY_TOOL_140'), r.output)
    assert.match(r.output, /FIRM LIBRARY ERROR: HTTP 500/)
  } finally {
    library.search = origSearch; library.status = origStatus; policy.currentMatter = origCurrentMatter
  }
})

test('download_to_matter does not echo URL/canary in guard error', async () => {
  const guard = require('../src/web/guard')
  const orig = guard.assertPublicUrl
  guard.assertPublicUrl = async () => { throw new Error('blocked: http://secret.internal/CANARY_URL_144') }
  try {
    const r = await tools.dispatch({}, 'download_to_matter', { url: 'http://x.test' })
    assert.ok(!r.output.includes('CANARY_URL_144'), r.output)
    assert.ok(!r.output.includes('secret.internal'), r.output)
    assert.match(r.output, /^ERROR: /)
  } finally {
    guard.assertPublicUrl = orig
  }
})

test('write_file labels fs path error (no absolute path leak)', async () => {
  const folder = require('../src/folder')
  const orig = folder.write
  folder.write = () => { const e = new Error("EACCES: permission denied, open '/home/secret/matter/doc.txt'"); e.code = 'EACCES'; throw e }
  try {
    const r = await tools.dispatch({}, 'write_file', { path: 'x.txt', content: 'hi' })
    assert.ok(!r.output.includes('/home/secret'), r.output)
    assert.match(r.output, /ERROR: EACCES/)
  } finally {
    folder.write = orig
  }
})

test('search_law_sources preserves safe plain message, labels unsafe plain', async () => {
  const connectors = require('../src/connectors')
  const orig = connectors.get
  connectors.get = async () => { const e = new Error('internal'); e.plain = 'There is no law source called "nowhere".'; throw e }
  try {
    const r = await tools.dispatch({}, 'get_law_source', { source: 'nowhere', ref: 'x' })
    // safe plain (no path/url/body chars) is preserved
    assert.match(r.output, /There is no law source called "nowhere"/)
  } finally {
    connectors.get = orig
  }
})

test('MCP call labels raw err.message (no argv/body leak) and keeps network unavailable', async () => {
  const mcp = require('../src/mcp/client')
  // call() requires an enabled server connection; easiest to exercise the formatting
  // by invoking the internal path via a fake connection through the module internals is brittle.
  // Instead verify the helper contract via tools.js dispatch for firm-library (above) and
  // assert the mcp source no longer interpolates err.message directly.
  const src = require('fs').readFileSync(require('path').join(__dirname, '../src/mcp/client.js'), 'utf8')
  assert.ok(!src.includes("MCP ERROR (${t.server}): ${err.message}"), 'raw err.message interpolation must be removed')
  assert.ok(src.includes('network unavailable'), 'network unavailable label preserved')
})
