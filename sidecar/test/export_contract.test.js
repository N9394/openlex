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

test('write:false suggestions point at the matter folder, records at the records folder', () => {
  const note = saved.exportItem(item.id, 'docx', { write: false })
  assert.match(note.file, new RegExp(`${require('../src/matterpath').folder(matterId)}[\\\\/]saved-Notice-periods\\.docx$`), note.file)
  const list = saved.exportList({ matterId, format: 'csv', write: false })
  assert.match(list.file, new RegExp(`${require('../src/matterpath').folder(matterId)}[\\\\/]saved-items\\.csv$`), list.file)
  const rec = record.exportRecord({ format: 'csv', write: false })
  assert.match(rec.file, /[\\/]records[\\/]ai-record-[\d-]+-[\d-]+\.csv$/, rec.file)
  const recMatter = record.exportRecord({ matterId, format: 'pdf', write: false })
  assert.match(recMatter.file, new RegExp(`${require('../src/matterpath').folder(matterId)}[\\\\/]ai-record-[\\d-]+-[\\d-]+\\.pdf$`), recMatter.file)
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

test('a stored analysis without any location still renders every export (legacy record)', () => {
  const id = 'an_fedcba9876543210'
  const legacy = {
    id, matterId, createdAt: '2026-01-01T00:00:00.000Z', overall: null, readability: {},
    document: { name: 'old-contract.docx', pages: 1, language: 'en' },
    summary: { what: 'A contract.', parties: [], keyPoints: [] },
    stats: { verified: 5, dropped: 0, lawSearches: 0, web: 0, high: 1, medium: 1, low: 0, errors: [], strategy: { mode: 'full', parts: 1 } },
    risks: [{ level: 'high', title: 'RISK-TITLE', why: 'Why', quote: 'q', sources: [] }],
    deadlines: [{ date: '', when: 'soon', what: 'DEADLINE-WHAT', importance: 'high', quote: 'q' }],
    obligations: [{ party: 'Tenant', duty: 'OBLIGATION-DUTY', quote: 'q' }],
    keyTerms: [{ term: 'TERM-NAME', value: 'v', quote: 'q' }],
    clauses: [{ kind: 'notable', title: 'CLAUSE-TITLE', quote: 'q' }],
    glossary: [],
  }
  fs.writeFileSync(path.join(config.DATA_DIR, 'analyses', `${id}.json`), JSON.stringify(legacy))
  for (const format of ['md', 'docx', 'pdf']) {
    const r = analysis.exportAnalysis(id, format, { write: false })
    assert.ok(r.bytes > 0, `${format} rendered for a legacy record`)
    if (format === 'md') {
      const md = Buffer.from(r.data, 'base64').toString('utf8')
      for (const s of ['RISK-TITLE', 'DEADLINE-WHAT', 'OBLIGATION-DUTY', 'TERM-NAME', 'CLAUSE-TITLE']) assert.ok(md.includes(s), `md keeps ${s}`)
    }
  }
  assert.doesNotThrow(() => analysis.brief(legacy), 'brief renders a legacy record')
})

test('a legacy string location keeps its text (not silently dropped)', () => {
  const id = 'an_1111222233334444'
  const legacy = {
    id, matterId, createdAt: '2026-01-01T00:00:00.000Z', overall: null, readability: {},
    document: { name: 'old-contract.docx', pages: 1, language: 'en' },
    summary: { what: 'A contract.', parties: [], keyPoints: [] },
    stats: { verified: 1, dropped: 0, lawSearches: 0, web: 0, high: 0, medium: 0, low: 1, errors: [], strategy: { mode: 'full', parts: 1 } },
    risks: [], obligations: [], keyTerms: [], clauses: [], glossary: [],
    deadlines: [{ date: '2027-01-01', what: 'Notice', importance: 'high', quote: 'q', location: '§ 3' }],
  }
  fs.writeFileSync(path.join(config.DATA_DIR, 'analyses', `${id}.json`), JSON.stringify(legacy))
  const md = Buffer.from(analysis.exportAnalysis(id, 'md', { write: false }).data, 'base64').toString('utf8')
  assert.ok(md.includes('§ 3'), 'the legacy location text survives the export')
})
