#!/usr/bin/env node
"use strict"
/**
 * Restore check for the two backup roots (data dir + workspace).
 *
 *   node scripts/restore-drill.js --data <dir> --workspace <dir> [--json]
 *
 * A backup is only restorable when BOTH roots are there and every path
 * stored in the batch and analysis records resolves to an existing file.
 * Prints the missing roots and the dead paths; exit code 1 when anything
 * is missing. Run it on the restored copy, before opening the app.
 */

const fs = require('fs')
const os = require('os')
const path = require('path')

const args = process.argv.slice(2)
const opt = (name) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : null }
const json = args.includes('--json')
const dataDir = path.resolve(opt('data') || process.env.LEXVAULT_DATA_DIR || path.join(os.homedir(), '.lexvault'))
const wsDir = path.resolve(opt('workspace') || process.env.OPENLEX_WORKSPACE || path.join(os.homedir(), 'LexVault'))

process.env.LEXVAULT_DATA_DIR = dataDir
process.env.OPENLEX_WORKSPACE = wsDir

const report = {
  ok: false,
  roots: {
    data: { path: dataDir, exists: fs.existsSync(dataDir) },
    workspace: { path: wsDir, exists: fs.existsSync(wsDir) },
  },
  missing: [],
  counts: {},
  deadPaths: [],
}
for (const [name, r] of Object.entries(report.roots)) if (!r.exists) report.missing.push(name)

if (!report.missing.length) {
  const workspace = require('../sidecar/src/workspace')
  workspace.setBase(wsDir)
  const matters = require('../sidecar/src/matters')
  const session = require('../sidecar/src/session')
  const batch = require('../sidecar/src/batch')
  const analysis = require('../sidecar/src/analysis')

  report.counts.matters = matters.list({ includeClosed: true }).length
  report.counts.sessions = session.list({ all: true, limit: 10000 }).length

  const batchDir = path.join(dataDir, 'batches')
  report.counts.batches = 0
  for (const f of (fs.existsSync(batchDir) ? fs.readdirSync(batchDir) : []).filter((x) => x.endsWith('.json'))) {
    try {
      const job = batch.get(f.replace(/\.json$/, ''))
      report.counts.batches++
      for (const file of job.files || []) {
        if (String(file.file).startsWith('att:')) continue
        if (!fs.existsSync(file.file)) report.deadPaths.push({ source: `batch:${job.id}`, path: file.file })
      }
    } catch (err) { report.deadPaths.push({ source: `batch:${f}`, path: String(err.message) }) }
  }

  const anDir = path.join(dataDir, 'analyses')
  report.counts.analyses = 0
  for (const f of (fs.existsSync(anDir) ? fs.readdirSync(anDir) : []).filter((x) => x.endsWith('.json'))) {
    try {
      const a = analysis.get(f.replace(/\.json$/, ''))
      report.counts.analyses++
      for (const p of [a.document?.path, ...Object.values(a.files || {})].filter(Boolean)) {
        if (!fs.existsSync(p)) report.deadPaths.push({ source: `analysis:${a.id}`, path: p })
      }
    } catch (err) { report.deadPaths.push({ source: `analysis:${f}`, path: String(err.message) }) }
  }
}

report.ok = report.missing.length === 0 && report.deadPaths.length === 0
if (json) console.log(JSON.stringify(report))
else {
  console.log(`data dir:  ${report.roots.data.path} ${report.roots.data.exists ? 'ok' : 'MISSING'}`)
  console.log(`workspace: ${report.roots.workspace.path} ${report.roots.workspace.exists ? 'ok' : 'MISSING'}`)
  if (report.ok) console.log(`ok: ${report.counts.matters} matters, ${report.counts.sessions} conversations, ${report.counts.batches} batches, ${report.counts.analyses} analyses - every stored path resolves`)
  for (const d of report.deadPaths) console.log(`dead: ${d.source} -> ${d.path}`)
  if (report.missing.length) console.log(`Restore incomplete: missing ${report.missing.join(', ')}. Copy both roots (data dir AND workspace) from the backup.`)
}
process.exitCode = report.ok ? 0 : 1
