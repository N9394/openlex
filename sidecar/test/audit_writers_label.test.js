"use strict"
/**
 * Label-only audit `error` fields at the remaining err.message writers
 * (item129, item122 residue): decide (remote + gowa), connectors run(),
 * mcp client. The chained audit log is metadata only (policy.js); these
 * sites stored String(err.message).slice(0,200) — decide's includes the
 * endpoint response body, connectors' embeds adapter detail, mcp's is
 * server-supplied error text that ALSO returned unsliced in the tool
 * output sent to the model. After the fix every sink carries a validated
 * label (HTTP status / short-token code / name), never the message.
 * Thrown errors to existing callers are unchanged.
 *
 * Also pins the connectors.test() control (standing item125 connectors
 * half): its error return is the curated plain sentence only.
 *
 *   node --test test/audit_writers_label.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-audit-writers-'))
process.env.LEXVAULT_DATA_DIR = DATA

const CANARY = 'CANARY129AUDITW upstream echoed the document'
let kevMode = 'fail500'

const kev = http.createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', () => {
    if (kevMode === 'fail500') {
      res.writeHead(500, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ error: CANARY }))
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ model: 'kev-latest', answers: { q1: { type: 'noul', noul: 0.9 } }, latency_ms: 1 }))
  })
})

let decide, policy, connectors, mcpClient
const auditLen = () => (fs.existsSync(policy.AUDIT_PATH) ? fs.readFileSync(policy.AUDIT_PATH, 'utf8').length : 0)
const auditDelta = (before) => (fs.existsSync(policy.AUDIT_PATH) ? fs.readFileSync(policy.AUDIT_PATH, 'utf8').slice(before) : '')
const deltaLines = (before) => auditDelta(before).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))

test.before(async () => {
  await new Promise((r) => kev.listen(0, '127.0.0.1', r))
  fs.mkdirSync(path.join(DATA, 'workspace'), { recursive: true })
  require('../src/workspace').setBase(path.join(DATA, 'workspace'))
  decide = require('../src/decide')
  policy = require('../src/policy')
  connectors = require('../src/connectors')
  mcpClient = require('../src/mcp/client')
  policy.setRule(null, { mode: 'allow-list', providers: ['web'] })
})
test.after(() => {
  try { mcpClient.stopAll() } catch { /* not connected */ }
  kev.close()
  fs.rmSync(DATA, { recursive: true, force: true })
})

test('decide remote 500+canary: audit error is HTTP 500, canary absent from audit delta', async () => {
  kevMode = 'fail500'
  decide.saveConfig({ url: `http://127.0.0.1:${kev.address().port}`, model: 'kev-latest' })
  const before = auditLen()
  await assert.rejects(
    () => policy.withMatter(null, () => decide.systemOne({ state: 'S1 text', questions: { q1: { type: 'noul', text: 'Is it valid?' } } })),
    /decision model HTTP 500/,
  )
  const fresh = auditDelta(before)
  assert.ok(!fresh.includes(CANARY), `canary in audit delta: ${fresh}`)
  assert.ok(deltaLines(before).some((l) => l.provider === 'decide' && l.call === 'systemone' && l.ok === false && l.error === 'HTTP 500'), `no HTTP 500 decide audit line: ${fresh}`)
})

test('decide gowa stub throw: audit error is a label, canary absent', async () => {
  const gowa = require('../src/gowa')
  const orig = gowa.systemOne
  gowa.systemOne = async () => { throw new Error(CANARY) }
  try {
    const before = auditLen()
    await assert.rejects(() => policy.withMatter(null, () => decide.systemOne({ state: 'S1', questions: { q1: { type: 'noul', text: '?' } }, use: 'gowa' })))
    const fresh = auditDelta(before)
    assert.ok(!fresh.includes(CANARY), `canary in audit delta: ${fresh}`)
    assert.ok(deltaLines(before).some((l) => l.provider === 'decide' && l.ok === false && l.error === 'Error'), `no label-only gowa audit line: ${fresh}`)
  } finally { gowa.systemOne = orig }
})

test('connectors run(): SourceError detail canary stays out of audit; test() error is plain-only (item125 control)', async () => {
  const ris = connectors.connector('ris')
  const origSearch = ris.search
  ris.search = async () => { throw new connectors.SourceError('RIS is not answering right now', 'down', CANARY) }
  try {
    const before = auditLen()
    const r = await policy.withMatter(null, () => connectors.search({ query: 'BGB', sources: ['ris'] }))
    assert.deepStrictEqual(r.searched, ['ris'])
    const fresh = auditDelta(before)
    assert.ok(!fresh.includes(CANARY), `canary (SourceError detail) in audit delta: ${fresh}`)
    assert.ok(deltaLines(before).some((l) => l.provider === 'source:ris' && l.ok === false && l.error === 'down'), `no label-only connector audit line: ${fresh}`)
    const t = await policy.withMatter(null, () => connectors.test('ris'))
    assert.strictEqual(t.ok, false)
    assert.ok(!String(t.error).includes(CANARY), 'canary detail in connectors.test() error')
    assert.match(String(t.error), /not answering/)
  } finally { ris.search = origSearch }
})

test('mcp client JSON-RPC error: audit error label-only AND returned output label-only, canary absent both', async () => {
  const script = path.join(DATA, 'fake129-mcp.js')
  fs.writeFileSync(script, `
let b=''; process.stdin.on('data', d => { b += d; let i; while ((i = b.indexOf('\\n')) >= 0) { const l = b.slice(0, i); b = b.slice(i + 1); if (!l.trim()) continue
  const m = JSON.parse(l); if (m.id === undefined) continue
  let out
  if (m.method === 'initialize') out = { jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fake129' } } }
  else if (m.method === 'tools/list') out = { jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'boom', description: 'always fails' }] } }
  else if (m.method === 'tools/call') out = { jsonrpc: '2.0', id: m.id, error: { code: -32000, message: ${JSON.stringify(CANARY)} } }
  if (out) process.stdout.write(JSON.stringify(out) + '\\n') } })`)
  mcpClient.upsertServer('fake129', { command: process.execPath, args: [script], enabled: true })
  policy.setRule(null, { mode: 'allow-list', providers: ['web', 'mcp:fake129'] })
  await mcpClient.connectAll()
  try {
    assert.ok(mcpClient.allTools().some((t) => t.qualified === 'mcp__fake129__boom'), 'fake tool not connected')
    const before = auditLen()
    const r = await policy.withMatter(null, () => mcpClient.callTool('mcp__fake129__boom', {}))
    assert.ok(!String(r.output).includes(CANARY), `canary in mcp tool output: ${r.output}`)
    assert.strictEqual(String(r.output), 'MCP ERROR (fake129): Error')
    const fresh = auditDelta(before)
    assert.ok(!fresh.includes(CANARY), `canary in audit delta: ${fresh}`)
    assert.ok(deltaLines(before).some((l) => l.provider === 'mcp:fake129' && l.ok === false && l.error === 'Error'), `no label-only mcp audit line: ${fresh}`)
  } finally {
    mcpClient.removeServer('fake129')
  }
})

test('healthy controls: decide ok path resolves, audit ok line carries no error field', async () => {
  kevMode = 'ok'
  const before = auditLen()
  const r = await policy.withMatter(null, () => decide.systemOne({ state: 'S1', questions: { q1: { type: 'noul', text: '?' } } }))
  kevMode = 'fail500'
  assert.strictEqual(r.answers.q1.noul, 0.9)
  assert.ok(deltaLines(before).some((l) => l.provider === 'decide' && l.ok === true && !('error' in l)), `no clean ok audit line: ${auditDelta(before)}`)
})
