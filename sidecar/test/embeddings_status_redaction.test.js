"use strict"
const assert = require('assert')
const http = require('http')
const os = require('os')
const path = require('path')
const fs = require('fs')

const CANARY = 'CANARY170_BODY'

;(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lexvault-emb-health-'))
  const server = http.createServer((req, res) => {
    res.writeHead(500, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ detail: CANARY, secret: 'token-xyz' }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))

  process.env.LEXVAULT_DATA_DIR = tmp
  process.env.LEXVAULT_EMBEDDINGS_URL = `http://127.0.0.1:${server.address().port}`
  process.env.LEXVAULT_LLM_URL = 'http://127.0.0.1:1'

  const modPath = require.resolve('../src/embeddings')
  delete require.cache[modPath]
  const embeddings = require('../src/embeddings')
  const h = await embeddings.appHealth()
  assert.strictEqual(h.ok, false)
  assert.strictEqual(h.error, 'HTTP 500')
  const blob = JSON.stringify(h)
  assert.ok(!blob.includes(CANARY), `appHealth leaked canary: ${blob}`)
  assert.ok(!blob.includes('token-xyz'), `appHealth leaked body: ${blob}`)

  server.close()
  console.log('embeddings_status_redaction.test.js — appHealth body redacted')
})().catch((err) => {
  console.error('FAIL:', err && err.stack || err)
  process.exit(1)
})
