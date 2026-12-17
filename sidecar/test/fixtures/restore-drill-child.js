"use strict"
// Read a restored data dir + workspace back as a new machine would (restore drill).
// Env: LEXVAULT_DATA_DIR, OPENLEX_WORKSPACE, RESTORE_AN_ID.
const fs = require('fs')
const ws = require('../../src/workspace')
ws.setBase(process.env.OPENLEX_WORKSPACE)
const matters = require('../../src/matters')
const session = require('../../src/session')
const batch = require('../../src/batch')
const analysis = require('../../src/analysis')

const out = { matters: matters.list({ includeClosed: true }).length, sessions: session.list({ all: true, limit: 10000 }).length }
const b = batch.list()[0]
if (b) {
  const job = batch.get(b.id)
  out.batch = { id: job.id, file: job.files[0].file, exists: fs.existsSync(job.files[0].file) }
}
const a = analysis.get(process.env.RESTORE_AN_ID)
out.analysis = { id: a.id, docPath: a.document.path, docExists: fs.existsSync(a.document.path) }
out.exportB64 = analysis.exportAnalysis(a.id, 'md').data
console.log(JSON.stringify(out))
