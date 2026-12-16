"use strict"
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-src-cap-'))
process.env.LEXVAULT_DATA_DIR = DATA

const bigText = 'x'.repeat(9 * 1024 * 1024) // > 8MB cap, valid JSON envelope
const srv = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x')
  res.writeHead(200, { 'Content-Type': 'application/json' })
  if (u.pathname === '/big') {
    return res.end(JSON.stringify({ data: { hits: [{ id: 1, title: 'Big', text: bigText }] } }))
  }
  return res.end(JSON.stringify({ data: { hits: [{ id: 7, title: 'Hello', text: 'world' }] } }))
})

let sources
test.before(async () => {
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  require('../src/workspace').setBase(path.join(DATA, 'workspace'))
  sources = require('../src/sources')
})
test.after(() => { srv.close(); fs.rmSync(DATA, { recursive: true, force: true }) })

const srcFor = (p) => ({
  type: 'http', kind: 'other', title: 'CapTest',
  url: `http://127.0.0.1:${srv.address().port}${p}?q={query}`,
  results: 'data.hits',
  fields: { id: 'id', title: 'title', text: 'text' },
})
const vars = { query: 'x', jurisdiction: '', lang: 'en', limit: 5 }

test('sources http adapter rejects oversized body (fail-before buffers fully)', async () => {
  await assert.rejects(() => sources.adapters.http('capsrc', srcFor('/big'), vars), /response too large/)
})

test('sources http adapter accepts normal response unchanged', async () => {
  const items = await sources.adapters.http('capsrc', srcFor('/small'), vars)
  assert.equal(items.length, 1)
  assert.equal(items[0].title, 'Hello')
  assert.equal(items[0].text, 'world')
})
