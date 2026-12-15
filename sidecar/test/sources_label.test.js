"use strict"
/**
 * Label-only skipped/audit reasons for source failures (item122; Polar
 * probe 315f4c087253 measured the leaks at 68327c3). The mcp arm threw the
 * first 200 chars of raw MCP output and the folder arm threw the resolved
 * absolute path; both landed verbatim in skipped[].reason (→ model-facing
 * tool output via tools.js "Not searched: …"), the audit line, and the
 * sources.test() error return. After the fix those sinks carry
 * `${name} failed (${label})` — validated status/code/name token only,
 * never err.message. The http arm's curated `${host} → HTTP ${status}`
 * reason is unchanged (control).
 *
 *   node --test test/sources_label.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-src-label-'))
process.env.LEXVAULT_DATA_DIR = DATA

const CANARY = 'CANARY_mcp_leak_7f3a9'
const MISSING_FOLDER = path.join(DATA, 'does-not-exist-122')

let mcpOut = `MCP ERROR: ${CANARY}`
let httpMode = '503'

const http503 = http.createServer((req, res) => {
  if (httpMode === 'badjson') {
    res.writeHead(200, { 'Content-Type': 'text/plain' })
    return res.end('CANARYHTTPSECRET body is not json')
  }
  res.writeHead(503, { 'Content-Type': 'text/plain' })
  res.end('down')
})

let sources, policy
const setSources = (s) => fs.writeFileSync(path.join(DATA, 'openlex.json'), JSON.stringify({ sources: s }))
const auditDelta = (before) => {
  const text = fs.existsSync(policy.AUDIT_PATH) ? fs.readFileSync(policy.AUDIT_PATH, 'utf8') : ''
  return text.slice(before)
}
const auditLen = () => (fs.existsSync(policy.AUDIT_PATH) ? fs.readFileSync(policy.AUDIT_PATH, 'utf8').length : 0)

test.before(async () => {
  await new Promise((r) => http503.listen(0, '127.0.0.1', r))
  fs.mkdirSync(path.join(DATA, 'workspace'), { recursive: true })
  require('../src/workspace').setBase(path.join(DATA, 'workspace'))
  const mcpClient = require('../src/mcp/client')
  mcpClient.status = () => [{ name: 'beck', remote: false }]
  mcpClient.callTool = async () => ({ output: mcpOut })
  sources = require('../src/sources')
  policy = require('../src/policy')
  policy.setRule(null, { mode: 'local-only' })
})
test.after(() => { http503.close(); fs.rmSync(DATA, { recursive: true, force: true }) })

test('mcp canary arm: skipped reason, audit line and test() error carry a label only — canary absent, source still named', async () => {
  setSources({ 'canary-mcp': { type: 'mcp', kind: 'commentary', tool: 'mcp__beck__search', args: { q: '{query}' } } })
  mcpOut = `MCP ERROR: ${CANARY}`
  const before = auditLen()
  const r = await policy.withMatter(null, () => sources.search({ query: 'Schadenersatz' }))
  assert.deepStrictEqual(r.searched, ['canary-mcp'])
  const reason = r.skipped.find((s) => s.source === 'canary-mcp')?.reason || ''
  assert.strictEqual(reason, 'canary-mcp failed (MCP_ERROR)')
  assert.ok(!reason.includes(CANARY), 'canary in skipped reason')
  const fresh = auditDelta(before)
  assert.ok(!fresh.includes(CANARY), `canary in audit line: ${fresh}`)
  const lines = fresh.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
  assert.ok(lines.some((l) => l.provider === 'source:canary-mcp' && l.ok === false && l.error === 'canary-mcp failed (MCP_ERROR)'), `no label-only audit line: ${fresh}`)
  const t = await policy.withMatter(null, () => sources.test('canary-mcp'))
  assert.strictEqual(t.ok, false)
  assert.ok(!String(t.error).includes(CANARY), 'canary in sources.test() error return')
})

test('folder missing arm: absolute path absent from skipped reason and audit line', async () => {
  setSources({ 'canary-folder': { type: 'folder', kind: 'firm', path: MISSING_FOLDER } })
  const before = auditLen()
  const r = await policy.withMatter(null, () => sources.search({ query: 'Schadenersatz' }))
  assert.deepStrictEqual(r.searched, ['canary-folder'])
  const reason = r.skipped.find((s) => s.source === 'canary-folder')?.reason || ''
  assert.strictEqual(reason, 'canary-folder failed (FOLDER_NOT_FOUND)')
  assert.ok(!reason.includes(MISSING_FOLDER) && !reason.includes(DATA), 'absolute path in skipped reason')
  const fresh = auditDelta(before)
  assert.ok(!fresh.includes(MISSING_FOLDER), `absolute path in audit line: ${fresh}`)
  const lines = fresh.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
  assert.ok(lines.some((l) => l.provider === 'source:canary-folder' && l.ok === false && l.error === 'canary-folder failed (FOLDER_NOT_FOUND)'), `no label-only audit line: ${fresh}`)
})

test('http control unchanged: curated host → HTTP status reason still surfaces', async () => {
  setSources({ 'kb-down': { type: 'http', kind: 'firm', url: `http://127.0.0.1:${http503.address().port}/search?q={query}`, results: 'data.hits' } })
  const r = await policy.withMatter(null, () => sources.search({ query: 'x' }))
  assert.deepStrictEqual(r.searched, ['kb-down'])
  assert.match(r.skipped.find((s) => s.source === 'kb-down')?.reason || '', /HTTP 503/)
})

test('http 200 non-JSON body: parse-error excerpt never reaches reason/audit/test() (label only)', async () => {
  httpMode = 'badjson'
  setSources({ 'kb-badjson': { type: 'http', kind: 'firm', url: `http://127.0.0.1:${http503.address().port}/search?q={query}`, results: 'data.hits' } })
  const before = auditLen()
  const r = await policy.withMatter(null, () => sources.search({ query: 'x' }))
  httpMode = '503'
  assert.deepStrictEqual(r.searched, ['kb-badjson'])
  const reason = r.skipped.find((s) => s.source === 'kb-badjson')?.reason || ''
  assert.strictEqual(reason, 'kb-badjson failed (SyntaxError)')
  assert.ok(!reason.includes('CANARYHTTPSECRET'), 'body excerpt in skipped reason')
  assert.ok(!auditDelta(before).includes('CANARYHTTPSECRET'), 'body excerpt in audit line')
  const t = await policy.withMatter(null, () => sources.test('kb-badjson'))
  assert.strictEqual(t.ok, false)
  assert.ok(!String(t.error).includes('CANARYHTTPSECRET'), 'body excerpt in sources.test() error')
})

test('healthy mcp control: plain-text output still returns a result, nothing skipped', async () => {
  setSources({ 'beck-ok': { type: 'mcp', kind: 'commentary', tool: 'mcp__beck__search', args: { q: '{query}' } } })
  mcpOut = 'A plain commentary answer.'
  const r = await policy.withMatter(null, () => sources.search({ query: 'x' }))
  assert.deepStrictEqual(r.skipped, [])
  assert.strictEqual(r.results.length, 1)
  assert.match(r.results[0].text, /plain commentary/)
})
