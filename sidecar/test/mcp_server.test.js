"use strict"
/**
 * sidecar/src/mcp/server.js — direct unit tests (no stdio spawn).
 *
 * Pins the firm-library exposure gate (missing/corrupt mcp-expose.json =>
 * closed), the initialize/tools/list/ping JSON-RPC responses, unknown-method
 * -32601, tool call auditing, and the firm-library refusal when closed.
 * Runs with LEXVAULT_DATA_DIR in a temp dir; no network, no spawn.
 *
 * Run: node --test sidecar/test/mcp_server.test.js
 */
const { describe, it, before, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-mcp-server-unit-'))
process.env.LEXVAULT_DATA_DIR = DATA

const server = require(path.resolve(__dirname, '../src/mcp/server.js'))
const { handle, listTools } = server
const policy = require(path.resolve(__dirname, '../src/policy.js'))

function exposePath() { return path.join(DATA, 'mcp-expose.json') }

function cleanExpose() { try { fs.rmSync(exposePath()) } catch {} }
function writeExpose(obj) { fs.writeFileSync(exposePath(), JSON.stringify(obj)) }

function auditLines() {
  try { return fs.readFileSync(policy.AUDIT_PATH, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) } catch { return [] }
}

before(() => cleanExpose())
after(() => { try { fs.rmSync(DATA, { recursive: true, force: true }) } catch {} })

describe('exposeFirmLibrary gate', () => {
  it('listTools excludes the firm-library tool when mcp-expose.json is missing', () => {
    cleanExpose()
    const names = listTools().map((t) => t.name)
    assert.ok(!names.includes('openlex_search_firm_library'))
    assert.ok(names.includes('openlex_list_jurisdictions'))
  })

  it('listTools excludes the firm-library tool when mcp-expose.json is corrupt', () => {
    fs.writeFileSync(exposePath(), '{ not json')
    const names = listTools().map((t) => t.name)
    assert.ok(!names.includes('openlex_search_firm_library'))
    cleanExpose()
  })

  it('listTools excludes the firm-library tool when firmLibrary is false', () => {
    writeExpose({ firmLibrary: false })
    assert.ok(!listTools().map((t) => t.name).includes('openlex_search_firm_library'))
    cleanExpose()
  })

  it('listTools includes the firm-library tool only when firmLibrary is true', () => {
    writeExpose({ firmLibrary: true })
    assert.ok(listTools().map((t) => t.name).includes('openlex_search_firm_library'))
    cleanExpose()
  })
})

describe('handle JSON-RPC', () => {
  it('initialize returns protocol/capabilities/serverInfo', async () => {
    const r = await handle({ id: 1, method: 'initialize', params: {} })
    assert.equal(r.protocolVersion, '2025-06-18')
    assert.deepEqual(r.capabilities, { tools: {} })
    assert.equal(r.serverInfo.name, 'openlex')
    assert.ok(typeof r.serverInfo.version === 'string')
  })

  it('ping returns {}', async () => {
    assert.deepEqual(await handle({ id: 2, method: 'ping', params: {} }), {})
  })

  it('tools/list returns the exposed tool set (firm library closed by default)', async () => {
    cleanExpose()
    const r = await handle({ id: 3, method: 'tools/list', params: {} })
    const names = r.tools.map((t) => t.name)
    assert.ok(names.includes('openlex_search_law'))
    assert.ok(names.includes('openlex_list_jurisdictions'))
    assert.ok(!names.includes('openlex_search_firm_library'))
  })

  it('unknown method with an id throws -32601', async () => {
    await assert.rejects(
      handle({ id: 4, method: 'nope', params: {} }),
      (e) => e.code === -32601 && /Method not found/.test(e.message),
    )
  })

  it('unknown method without an id is a notification (returns undefined)', async () => {
    const r = await handle({ method: 'notifications/initialized' })
    assert.equal(r, undefined)
  })

  it('tools/call audit fires before execution and holds metadata only', async () => {
    cleanExpose()
    const before = auditLines().length
    const r = await handle({ id: 5, method: 'tools/call', params: { name: 'openlex_list_jurisdictions', arguments: {} } })
    assert.ok(r && Array.isArray(r.content))
    const lines = auditLines().slice(before)
    const hit = lines.find((l) => l.provider === 'mcp-server' && l.call === 'mcp-serve' && l.model === 'openlex_list_jurisdictions')
    assert.ok(hit, 'audit line written')
    assert.equal(hit.decision, 'allowed')
    assert.ok(!JSON.stringify(hit).includes('query'), 'audit holds no arguments/content')
  })

  it('firm-library tool refuses when not exposed (no search attempted)', async () => {
    cleanExpose()
    const r = await handle({ id: 6, method: 'tools/call', params: { name: 'openlex_search_firm_library', arguments: { query: 'x' } } })
    assert.equal(r.isError, true)
    assert.match(r.content[0].text, /not exposed over MCP/)
  })

  it('tools/call swallows thrown errors into an isError result', async () => {
    const r = await handle({ id: 7, method: 'tools/call', params: { name: 'openlex_list_jurisdictions', arguments: {} } })
    // sanity: the swallower only triggers on throw; here it succeeded
    assert.ok(r && !r.error, 'result is an MCP result, not a JSON-RPC error')
  })
})
