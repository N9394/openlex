"use strict"
/**
 * McpSession.send() must not buffer unbounded MCP endpoint responses
 * (autolab item 19; PR316 named follow-up). Fail-before on pristine
 * ced50d3: oversized JSON and event-stream bodies are fully buffered
 * and accepted. Pass-after: both reject "response too large" via a
 * streaming bounded read; normal JSON/SSE answers unchanged.
 *
 *   node --test test/mcp_http_read_cap.test.js
 *
 * Offline: local stub HTTP server on 127.0.0.1 only.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')

const { McpSession, MAX_BODY_BYTES } = require('../src/connectors/mcp_http')

const CAP = typeof MAX_BODY_BYTES === 'number' ? MAX_BODY_BYTES : 8 * 1024 * 1024

function serve(handler) {
  const server = http.createServer(handler)
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    resolve({
      url: `http://127.0.0.1:${server.address().port}/mcp`,
      close: () => new Promise((r) => server.close(r)),
    })
  }))
}

function readBody(req) {
  return new Promise((resolve) => {
    let b = ''
    req.on('data', (d) => { b += d })
    req.on('end', () => { try { resolve(JSON.parse(b)) } catch { resolve({}) } })
  })
}

const smallResult = { tools: [{ name: 'echo', description: 'Echo' }] }

async function stubWith(mode) {
  return serve(async (req, res) => {
    const msg = await readBody(req)
    const payload = mode === 'big-json'
      ? JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'echo', pad: 'x'.repeat(CAP + 1024 * 1024) }] } })
      : null
    if (mode === 'big-sse') {
      const data = JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'echo', pad: 'x'.repeat(CAP + 1024 * 1024) }] } })
      res.setHeader('content-type', 'text/event-stream')
      return res.end(`event: message\ndata: ${data}\n\n`)
    }
    if (mode === 'sse') {
      const data = JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: smallResult })
      res.setHeader('content-type', 'text/event-stream')
      return res.end(`event: message\ndata: ${data}\n\n`)
    }
    res.setHeader('content-type', 'application/json')
    res.end(payload || JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: smallResult }))
  })
}

test('send rejects oversized JSON body (not buffered/accepted)', async () => {
  const s = await stubWith('big-json')
  try {
    const session = new McpSession({ url: s.url, label: 'Stub MCP' })
    await assert.rejects(session.tools(), (e) => /response too large/.test(e?.message || ''))
  } finally { await s.close() }
})

test('send rejects oversized event-stream body (not buffered/accepted)', async () => {
  const s = await stubWith('big-sse')
  try {
    const session = new McpSession({ url: s.url, label: 'Stub MCP' })
    await assert.rejects(session.tools(), (e) => /response too large/.test(e?.message || ''))
  } finally { await s.close() }
})

test('send accepts normal small JSON answer unchanged', async () => {
  const s = await stubWith('json')
  try {
    const session = new McpSession({ url: s.url, label: 'Stub MCP' })
    assert.deepEqual(await session.tools(), smallResult.tools)
  } finally { await s.close() }
})

test('send accepts normal small event-stream answer unchanged', async () => {
  const s = await stubWith('sse')
  try {
    const session = new McpSession({ url: s.url, label: 'Stub MCP' })
    assert.deepEqual(await session.tools(), smallResult.tools)
  } finally { await s.close() }
})
