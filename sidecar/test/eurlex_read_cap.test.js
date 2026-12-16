"use strict"
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')

test('eurlex.text rejects oversized body (fail-before: full buffer, pass-after: capped error)', async () => {
  const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-eurlex-cap-'))
  const prev = { data: process.env.LEXVAULT_DATA_DIR, sparql: process.env.OPENLEX_CELLAR_SPARQL, base: process.env.OPENLEX_CELLAR_BASE }
  process.env.LEXVAULT_DATA_DIR = DATA
  const big = Buffer.alloc(9 * 1024 * 1024, 0x58) // > 8MB cap
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x')
    if (u.pathname.startsWith('/celex/')) {
      res.writeHead(200, { 'Content-Type': 'application/xhtml+xml' })
      return res.end(big)
    }
    res.writeHead(404); res.end()
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${srv.address().port}`
  process.env.OPENLEX_CELLAR_SPARQL = `${base}/sparql`
  process.env.OPENLEX_CELLAR_BASE = `${base}/celex`
  // fresh require
  const modPath = require.resolve('../src/web/eurlex')
  delete require.cache[modPath]
  const eurlex = require('../src/web/eurlex')
  try {
    await assert.rejects(
      () => eurlex.text('32016R0679', { lang: 'en', article: null, preferConsolidated: false }),
      /response too large/
    )
  } finally {
    srv.close()
    delete require.cache[modPath]
    // restore env
    if (prev.data === undefined) delete process.env.LEXVAULT_DATA_DIR; else process.env.LEXVAULT_DATA_DIR = prev.data
    if (prev.sparql === undefined) delete process.env.OPENLEX_CELLAR_SPARQL; else process.env.OPENLEX_CELLAR_SPARQL = prev.sparql
    if (prev.base === undefined) delete process.env.OPENLEX_CELLAR_BASE; else process.env.OPENLEX_CELLAR_BASE = prev.base
    fs.rmSync(DATA, { recursive: true, force: true })
  }
})
