"use strict"
/**
 * Purging a matter: first a manifest of everything stored under its id, then
 * an explicit delete of exactly that.
 *
 *   plan(matterId)              what would be removed, per store (no writes)
 *   purge(matterId, { yes })    the same plan, executed; refuses without yes
 *
 * Content is removed from every store: analyses, batches, attachments,
 * activity, saved items, session turns, workspace history and the matter's
 * workspace folder, the policy rule and the matter entry. The AI record and
 * the audit log hold metadata only (never content) and are left to their
 * retention policy: they are listed, never deleted here.
 */

const fs = require('fs')
const path = require('path')
const { DATA_DIR } = require('./config')

const size = (p) => { try { return fs.statSync(p).size } catch { return 0 } }
const exists = (p) => { try { fs.statSync(p); return true } catch { return false } }

function listDir(dir, filter) {
  try { return fs.readdirSync(dir).filter(filter).map((f) => path.join(dir, f)) } catch { return [] }
}

/** Every file under a directory, with its size. */
function walk(dir) {
  const out = []
  const visit = (d) => {
    let entries = []
    try { entries = fs.readdirSync(d, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const p = path.join(d, e.name)
      if (e.isDirectory()) visit(p)
      else if (e.isFile()) out.push(p)
    }
  }
  visit(dir)
  return out
}

/** The matterId a stored JSON record carries, or null. */
function jsonMatter(file, field = 'matterId') {
  try { return JSON.parse(fs.readFileSync(file, 'utf8'))[field] || null } catch { return null }
}

/** One store's share of the plan: files to delete (or rewrite) and records. */
function step(store, { files = [], records = 0, note = '', run = null }) {
  return { store, files, records, bytes: files.reduce((n, f) => n + size(f), 0), note, run }
}

/** Session files that hold turns of this matter: shared jsonl, rewritten line by line. */
function sessionPlan(matterId) {
  const dir = path.join(DATA_DIR, 'sessions')
  const out = []
  for (const file of listDir(dir, (f) => f.endsWith('.jsonl'))) {
    let lines = []
    try { lines = fs.readFileSync(file, 'utf8').split('\n') } catch { continue }
    const keep = []
    let removed = 0
    for (const line of lines) {
      if (!line) { keep.push(line); continue }
      let msg = null
      try { msg = JSON.parse(line) } catch { /* a damaged line is kept as it is */ }
      if (msg && msg.matterId === matterId) removed++
      else keep.push(line)
    }
    if (removed) out.push({ file, removed, keep })
  }
  return out
}

/** The plan for one matter: matter entry, every store, and what is kept by design. */
function plan(matterId) {
  const matters = require('./matters')
  const workspace = require('./workspace')
  const matter = matters.get(matterId)
  if (!matter) throw new Error(`unknown matter: ${matterId}`)
  const steps = []

  for (const [store, dir] of [
    ['analyses', path.join(DATA_DIR, 'analyses')],
    ['batches', path.join(DATA_DIR, 'batches')],
  ]) {
    const files = listDir(dir, (f) => f.endsWith('.json') && jsonMatter(path.join(dir, f)) === matterId)
    if (files.length) steps.push(step(store, { files, records: files.length, run: () => files.forEach((f) => fs.rmSync(f, { force: true })) }))
  }

  const attDir = path.join(DATA_DIR, 'attachments')
  const attMeta = listDir(attDir, (f) => f.endsWith('.json') && jsonMatter(path.join(attDir, f)) === matterId)
  if (attMeta.length) {
    const files = attMeta.flatMap((j) => [j, j.replace(/\.json$/, '.txt')]).filter(exists)
    steps.push(step('attachments', { files, records: attMeta.length, run: () => files.forEach((f) => fs.rmSync(f, { force: true })) }))
  }

  const activityFile = require('./activity').fileFor(matterId)
  if (exists(activityFile)) steps.push(step('activity', { files: [activityFile], records: 1, run: () => fs.rmSync(activityFile, { force: true }) }))

  const saved = require('./saved')
  const savedItems = saved.list({ matterId }) || []
  if (savedItems.length) steps.push(step('saved', { records: savedItems.length, note: 'items', run: () => savedItems.forEach((i) => saved.remove(i.id)) }))

  const sessions = sessionPlan(matterId)
  if (sessions.length) {
    steps.push(step('sessions', {
      files: sessions.map((s) => s.file),
      records: sessions.reduce((n, s) => n + s.removed, 0),
      note: 'turns rewritten out of shared files',
      run: () => {
        for (const s of sessions) {
          const tmp = `${s.file}.${process.pid}.tmp`
          fs.writeFileSync(tmp, s.keep.join('\n'), 'utf8')
          fs.renameSync(tmp, s.file)
        }
      },
    }))
  }

  const folder = workspace.matterFolder(require('./workflows').matterLabel(matterId))
  const history = path.join(workspace.base(), '.openlex', 'history', folder)
  const historyFiles = walk(history)
  if (historyFiles.length) steps.push(step('workspace-history', { files: historyFiles, records: historyFiles.length, run: () => fs.rmSync(history, { recursive: true, force: true }) }))

  const matterFolder = path.join(workspace.base(), folder)
  const documents = walk(matterFolder)
  if (documents.length) steps.push(step('workspace-folder', { files: documents, records: documents.length, note: 'documents', run: () => fs.rmSync(matterFolder, { recursive: true, force: true }) }))

  steps.push(step('matter', { files: [matters.MATTERS_PATH, require('./policy').POLICY_PATH], records: 1, run: () => matters.remove(matterId) }))

  // Metadata that stays: the audit log feeds the AI record and follows its
  // retention setting (record.applyRetention). Never content, never deleted here.
  const auditPath = require('./policy').AUDIT_PATH
  let auditLines = 0
  try {
    auditLines = fs.readFileSync(auditPath, 'utf8').split('\n').filter((l) => l.includes(matterId)).length
  } catch { /* no audit log */ }
  const kept = []
  if (auditLines) kept.push({ store: 'audit-log', file: auditPath, records: auditLines, reason: 'metadata only; kept for the AI record, removed only by its retention policy' })

  return { matter: { id: matter.id, title: matter.title }, steps, kept }
}

/** The plan as plain JSON (no functions), for the API and the CLI. */
function describe(matterId) {
  const p = plan(matterId)
  return {
    matter: p.matter,
    stores: p.steps.map((s) => ({ store: s.store, files: s.files.length, records: s.records, bytes: s.bytes, ...(s.note ? { note: s.note } : {}) })),
    total: { files: p.steps.reduce((n, s) => n + s.files.length, 0), records: p.steps.reduce((n, s) => n + s.records, 0), bytes: p.steps.reduce((n, s) => n + s.bytes, 0) },
    kept: p.kept,
  }
}

/**
 * Execute the plan. Without `yes` nothing is written: the manifest is
 * returned instead, so a caller cannot delete a matter by accident.
 */
function purge(matterId, { yes = false } = {}) {
  const p = plan(matterId)
  if (!yes) return { purged: false, ...describe(matterId) }
  for (const s of p.steps) if (s.run) s.run()
  return {
    purged: true,
    matter: { id: p.matter.id, title: p.matter.title },
    stores: p.steps.map((s) => ({ store: s.store, files: s.files.length, records: s.records, bytes: s.bytes })),
    kept: p.kept,
  }
}

module.exports = { plan, describe, purge }
