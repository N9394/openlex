"use strict"
/**
 * Export destination contract (UX audit F-10/F-26/F-12): with write:false
 * every export kind renders its bytes and suggests the destination
 * (matter folder, or the records folder for the AI record) WITHOUT
 * writing — so a cancelled save dialog leaves no file anywhere. The
 * default remains the direct write for CLI/programmatic callers, where
 * issuing the command is itself the confirmation.
 *
 *   node --test test/export_contract.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-export-contract-'))
process.env.LEXVAULT_DATA_DIR = DATA

const ws = require('../src/workspace')
ws.setBase(path.join(DATA, 'ws'))
test.after(() => fs.rmSync(DATA, { recursive: true, force: true }))

const matters = require('../src/matters')
const saved = require('../src/saved')
const record = require('../src/record')
const analysis = require('../src/analysis')
const config = require('../src/config')

const matterId = matters.create({ title: 'Export contract', number: '2026-99' }).id
const item = saved.add({ matterId, kind: 'note', title: 'Notice periods', content: '# Notice periods\n\nThree months to the end of a quarter.', tags: ['notice'] })

// A minimal stored analysis (the shape exportAnalysis renders).
const AN_ID = 'an_0123456789abcdef'
{
  const dir = path.join(config.DATA_DIR, 'analyses')
  fs.mkdirSync(dir, { recursive: true })
  const a = {
    id: AN_ID, matterId, createdAt: '2026-12-14T00:00:00.000Z', overall: null, readability: {},
    document: { name: 'contract.docx', pages: 1, language: 'en' },
    summary: { what: 'A contract.', parties: [], keyPoints: [] },
    stats: { verified: 1, dropped: 0, lawSearches: 0, web: 0, high: 0, medium: 1, low: 0, errors: [], strategy: { mode: 'full', parts: 1 } },
    risks: [{ level: 'medium', title: 'Risk', why: 'Why', quote: 'some quote', location: { text: '§ 1' }, sources: [] }],
    deadlines: [], obligations: [], keyTerms: [], clauses: [], glossary: [],
  }
  fs.writeFileSync(path.join(dir, `${AN_ID}.json`), JSON.stringify(a))
}

// A stored analysis from before `location` existed on findings: every row
// renders without it (an old record must not crash an export).
const LEGACY_ID = 'an_fedcba9876543210'
{
  const dir = path.join(config.DATA_DIR, 'analyses')
  fs.mkdirSync(dir, { recursive: true })
  const a = {
    id: LEGACY_ID, matterId, createdAt: '2026-12-14T00:00:00.000Z', overall: null, readability: {},
    document: { name: 'legacy.docx', pages: 1, language: 'en' },
    summary: { what: 'A legacy record.', parties: [], keyPoints: [] },
    stats: { verified: 1, dropped: 0, lawSearches: 0, web: 0, high: 0, medium: 1, low: 0, errors: [], strategy: { mode: 'full', parts: 1 } },
    risks: [{ level: 'medium', title: 'Legacy risk', why: 'Why', quote: 'risk quote', sources: [] }],
    deadlines: [{ when: '2026-12-31', what: 'Legacy deadline', importance: 'medium', quote: 'deadline quote' }],
    obligations: [{ party: 'Acme', duty: 'Legacy duty', quote: 'duty quote' }],
    keyTerms: [{ term: 'Legacy term', value: '1 year', quote: 'term quote' }],
    clauses: [], glossary: [],
  }
  fs.writeFileSync(path.join(dir, `${LEGACY_ID}.json`), JSON.stringify(a))
}

/** Every file under the workspace (relative), for before/after snapshots. */
function workspaceFiles() {
  const out = []
  const walk = (dir, rel) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) walk(path.join(dir, e.name), r)
      else out.push(r)
    }
  }
  if (fs.existsSync(ws.base())) walk(ws.base(), '')
  return out.sort()
}

const noWrite = (r, label) => {
  assert.strictEqual(r.written, false, `${label}: written must be false`)
  assert.ok(path.isAbsolute(r.file), `${label}: suggested file must be absolute, got ${r.file}`)
  assert.ok(!fs.existsSync(r.file), `${label}: no file may exist at the suggested path before confirm (${r.file})`)
  assert.ok(Buffer.from(r.data, 'base64').length > 0, `${label}: rendered bytes present`)
  assert.ok(r.bytes > 0 && r.name.endsWith(path.extname(r.file)), `${label}: name/bytes coherent`)
}

test('write:false renders every kind and writes nothing (cancel leaves no file)', () => {
  const before = workspaceFiles()
  for (const format of ['docx', 'pdf', 'md']) noWrite(saved.exportItem(item.id, format, { write: false }), `saved note ${format}`)
  noWrite(saved.exportList({ matterId, format: 'csv', write: false }), 'saved list csv')
  noWrite(saved.exportList({ matterId, format: 'docx', write: false }), 'saved list bulk docx')
  for (const format of ['pdf', 'csv']) {
    noWrite(record.exportRecord({ matterId, format, write: false }), `record (matter) ${format}`)
    noWrite(record.exportRecord({ format, write: false }), `record (all matters) ${format}`)
  }
  for (const format of ['docx', 'pdf', 'csv']) noWrite(analysis.exportAnalysis(AN_ID, format, { write: false }), `analysis ${format}`)
  assert.deepStrictEqual(workspaceFiles(), before, 'the workspace must be unchanged by render-only exports')
})

test('a legacy stored analysis without location exports Word, PDF and Markdown', () => {
  for (const format of ['docx', 'pdf', 'md']) {
    const r = analysis.exportAnalysis(LEGACY_ID, format, { write: false })
    assert.ok(r.bytes > 0, `${format}: rendered bytes present`)
  }
  const md = Buffer.from(analysis.exportAnalysis(LEGACY_ID, 'md', { write: false }).data, 'base64').toString('utf8')
  for (const row of ['Legacy risk', 'Legacy deadline', 'Legacy duty', 'Legacy term']) {
    assert.ok(md.includes(row), `md keeps the row text: ${row}`)
  }
  assert.ok(analysis.brief(analysis.get(LEGACY_ID)).includes('Legacy risk'), 'brief keeps the risk title')
})

test('write:false suggestions point at the matter folder, records at the records folder', () => {
  const note = saved.exportItem(item.id, 'docx', { write: false })
  assert.match(note.file, /2026-99_Export_contract[\\/]saved-Notice-periods\.docx$/, note.file)
  const list = saved.exportList({ matterId, format: 'csv', write: false })
  assert.match(list.file, /2026-99_Export_contract[\\/]saved-items\.csv$/, list.file)
  const rec = record.exportRecord({ format: 'csv', write: false })
  assert.match(rec.file, /[\\/]records[\\/]ai-record-[\d-]+-[\d-]+\.csv$/, rec.file)
  const recMatter = record.exportRecord({ matterId, format: 'pdf', write: false })
  assert.match(recMatter.file, /2026-99_Export_contract[\\/]ai-record-[\d-]+-[\d-]+\.pdf$/, recMatter.file)
})

test('rendered bytes are the real documents (PDF explains itself by existing)', () => {
  const pdf = saved.exportItem(item.id, 'pdf', { write: false })
  const buf = Buffer.from(pdf.data, 'base64')
  assert.strictEqual(buf.subarray(0, 5).toString(), '%PDF-')
  assert.strictEqual(pdf.mime, 'application/pdf')
  const docx = saved.exportItem(item.id, 'docx', { write: false })
  assert.strictEqual(Buffer.from(docx.data, 'base64').readUInt32LE(0), 0x04034b50, 'docx is a zip')
  const md = saved.exportItem(item.id, 'md', { write: false })
  assert.match(Buffer.from(md.data, 'base64').toString('utf8'), /^# Notice periods/)
  const csv = Buffer.from(saved.exportList({ matterId, format: 'csv', write: false }).data, 'base64').toString('utf8')
  assert.match(csv, /^﻿Kind,Title,Tags,Saved,Text/)
})

test('the API passes write:false through (POST /api/saved/export, /api/record/export)', async () => {
  const h = saved.handle('POST', '/api/saved/export', null, { id: item.id, format: 'pdf', write: false })
  assert.strictEqual(h.status, 200)
  noWrite(h.json, 'POST /api/saved/export pdf')
  const rh = await record.handle('POST', '/api/record/export', new URLSearchParams(''), { format: 'csv', write: false })
  assert.strictEqual(rh.status, 200)
  noWrite(rh.json, 'POST /api/record/export csv')
})

test('default still writes directly (CLI/programmatic callers confirm by issuing)', () => {
  const w = saved.exportItem(item.id, 'docx')
  assert.ok(fs.existsSync(w.file), 'direct export writes the file')
  assert.strictEqual(w.written, undefined)
  const r = record.exportRecord({ format: 'csv' })
  assert.ok(fs.existsSync(r.file), 'direct record export writes the file')
  const a = analysis.exportAnalysis(AN_ID, 'docx')
  assert.ok(fs.existsSync(a.file), 'direct analysis export writes the file')
})
