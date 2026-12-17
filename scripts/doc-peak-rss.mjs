#!/usr/bin/env node
/**
 * Peak-RSS / wall-time probe for reading and preparing a large document for
 * analysis (readDocument → outline map → strategy → part split), by page
 * count for PDF and Word.
 *
 * The fixtures are generated with the product's own writers (pdf.js,
 * docx_write.js): no new dependency and no fixture is committed. One DOCX
 * "page" is 3,000 characters, the product's own pagesOf() heuristic (a DOCX
 * has no page markers); a PDF page is a real page.
 *
 *   node scripts/doc-peak-rss.mjs                      measure all page points
 *   node scripts/doc-peak-rss.mjs --sizes-mb 10,50,100 measure the byte-size axis
 *   node scripts/doc-peak-rss.mjs --runs 5 --json out.json
 *   node scripts/doc-peak-rss.mjs --json out.json --merge     add this run's points to an existing snapshot
 *   node scripts/doc-peak-rss.mjs --check scripts/doc-peak-rss.snapshot.json
 *   node --test scripts/doc-peak-rss.test.mjs           unit tests of the summary math
 *
 * A point that cannot be read (for example a Word file whose XML exceeds the
 * reader's 256 MB per-part inflate cap) is recorded as ERROR and ends its
 * series; a point that runs past --timeout-s (default 600) is recorded as a
 * timeout.
 *
 * Exit: 0 pass, 1 gate regression, 2 fixture generation failed, 3 measurement failed.
 *
 * No model is called: the probe measures ingestion plus the local analysis
 * preparation. The LLM request/response is not part of the measurement.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const SELF = fileURLToPath(import.meta.url)
const ROOT = path.resolve(path.dirname(SELF), '..')
const require = createRequire(import.meta.url)
const sidecar = (p) => require(path.join(ROOT, 'sidecar', p))

export const SIZES = [10, 50, 200, 500]
export const MB_SIZES = [10, 50, 100]
export const FORMATS = ['pdf', 'docx']
export const BUDGET_MB = 512
const TOLERANCE = 1.3
const FLOOR_MB = 48

// ── summary math (pure, unit-tested) ────────────────────────────────────────
export function median(xs) {
  const s = [...xs].sort((a, b) => a - b)
  if (!s.length) return null
  const m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

export function stats(xs) {
  if (!xs.length) return null
  return { median: median(xs), min: Math.min(...xs), max: Math.max(...xs), n: xs.length }
}

/** Least-squares slope of y over x. */
export function slope(points) {
  const n = points.length
  if (n < 2) return 0
  const mx = points.reduce((s, p) => s + p.x, 0) / n
  const my = points.reduce((s, p) => s + p.y, 0) / n
  let num = 0
  let den = 0
  for (const p of points) { num += (p.x - mx) * (p.y - my); den += (p.x - mx) ** 2 }
  return den ? num / den : 0
}

/**
 * The knee: the first size whose marginal MB/page is more than twice the
 * 10→50 marginal (floored at 0.05 MB/page so a flat start cannot make every
 * later point a knee). `points` is [{ pages, rssMB }] sorted by pages.
 */
export function knee(points) {
  if (points.length < 3) return null
  const base = Math.max((points[1].rssMB - points[0].rssMB) / (points[1].pages - points[0].pages), 0.05)
  for (let i = 1; i < points.length; i++) {
    const m = (points[i].rssMB - points[i - 1].rssMB) / (points[i].pages - points[i - 1].pages)
    if (m > 2 * base) return points[i].pages
  }
  return null
}

/** First size whose median peak RSS is over the budget, or null. */
export function firstAbove(points, budgetMB = BUDGET_MB) {
  return points.find((p) => p.rssMB > budgetMB)?.pages ?? null
}

// ── fixtures (product writers only) ─────────────────────────────────────────
const CLAUSE = 'The Supplier shall indemnify the Customer for direct damages caused by breach of this Agreement, subject to the limitations set out in Section 9. '
const WORDS = 'agreement supplier customer liability indemnity termination notice payment invoice delivery warranty confidentiality governing law jurisdiction clause section schedule annex exhibit obligation remedy damage default consent assignment subcontract force majeure'.split(' ')

/**
 * A deterministic legal-style paragraph with unique numbers and a reference,
 * so a Word fixture compresses like a real document (about 5:1) instead of
 * 100:1 boilerplate. No trailing space (the reader trims it).
 */
function variedPara(i) {
  let x = (i * 2654435761) % 4294967296
  const next = () => (x = (x * 1103515245 + 12345) % 2147483648)
  const words = []
  for (let k = 0; k < 30; k++) words.push(WORDS[next() % WORDS.length])
  return `§ ${i}. ${words.join(' ')}. Amount EUR ${i * 7919}. Reference ${next().toString(36).toUpperCase()}-${i}.`
}

function pdfFixture(targetPages) {
  const { renderPdf } = sidecar('src/pdf')
  const count = (buf) => Number((buf.toString('latin1').match(/\/Count (\d+)/) || [])[1])
  const make = (rows) => renderPdf([{ title: 'Service Agreement', rows: Array.from({ length: rows }, (_, i) => [`§ ${i + 1}`, CLAUSE + CLAUSE]) }])
  let lo = 1
  let hi = targetPages * 80
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (count(make(mid)) < targetPages) lo = mid + 1
    else hi = mid
  }
  return make(lo)
}

function docxFixture(targetPages) {
  const { docxBuffer } = sidecar('src/docx_write')
  const target = targetPages * 3000 // pagesOf(): ~3,000 characters per page
  // No trailing spaces: the reader strips spaces before a paragraph break and
  // trims the end, which would make the fixture shorter than the target.
  const BASE = CLAUSE.trimEnd()
  const blocks = []
  let chars = 0
  const add = (text) => { chars += text.length + (blocks.length ? 1 : 0); blocks.push({ text }) }
  while (target - chars - (blocks.length ? 1 : 0) > BASE.length) add(BASE)
  const room = target - chars - (blocks.length ? 1 : 0)
  if (room > 0) add('x'.repeat(room))
  return docxBuffer(blocks)
}

function pdfFixtureBytes(targetBytes) {
  const { renderPdf } = sidecar('src/pdf')
  const make = (n) => renderPdf([{ title: 'Service Agreement', rows: Array.from({ length: n }, (_, i) => [`§ ${i + 1}`, `${variedPara(i)} ${variedPara(i + 1)}`]) }])
  let hi = 64
  while (make(hi).length < targetBytes) hi *= 2
  let lo = 1
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (make(mid).length < targetBytes) lo = mid + 1
    else hi = mid
  }
  return make(lo)
}

function docxFixtureBytes(targetBytes) {
  const { docxBuffer } = sidecar('src/docx_write')
  const make = (n) => docxBuffer(Array.from({ length: n }, (_, i) => ({ text: variedPara(i) })))
  let n = Math.max(1, Math.ceil(2000 * (targetBytes / make(2000).length)))
  let buf = make(n)
  for (let i = 0; i < 2 && buf.length < targetBytes; i++) { n = Math.ceil(n * (targetBytes / buf.length)); buf = make(n) }
  return buf
}

/** Generate (once, cached in dir) and describe one fixture. */
function fixtureFor(dir, format, size, axis = 'pages') {
  fs.mkdirSync(dir, { recursive: true })
  const tag = axis === 'mb' ? `${size}mb` : `${size}`
  const file = path.join(dir, `${format}-${tag}.${format}`)
  if (!fs.existsSync(file)) {
    // Just under the product's per-file limit: 100 MB means "at the limit",
    // and limits.checkSize rejects anything above it.
    const target = Math.min(size * 1048576, sidecar('src/limits').maxFileBytes() - 1024)
    const buf = axis === 'mb'
      ? (format === 'pdf' ? pdfFixtureBytes(target) : docxFixtureBytes(target))
      : (format === 'pdf' ? pdfFixture(size) : docxFixture(size))
    fs.writeFileSync(file, buf)
  }
  return { format, size, axis, file, bytes: fs.statSync(file).size }
}

// ── one probe run: a child process, so peak RSS is per-document ─────────────
async function probeWork(file) {
  const read = sidecar('src/read')
  const { Document } = sidecar('src/doc')
  const strategy = sidecar('src/strategy')
  const { splitParts } = sidecar('src/analysis')
  const t0 = process.hrtime.bigint()
  const r = await read.readDocument({ file }, { ocr: false })
  const t1 = process.hrtime.bigint()
  const outline = new Document(r.text, 'outline').map()
  const t2 = process.hrtime.bigint()
  const st = strategy.forModel({ tokens: r.tokens, role: 'analyze' })
  const parts = splitParts(r.text, st.partChars)
  const t3 = process.hrtime.bigint()
  const mem = process.memoryUsage()
  return {
    file,
    pages: r.pages,
    chars: r.chars,
    tokens: r.tokens,
    sections: outline.sections.length,
    headings: outline.sections.filter((s) => s.heading).length,
    parts: parts.length,
    mode: st.mode,
    kind: st.kind,
    readMs: Number(t1 - t0) / 1e6,
    mapMs: Number(t2 - t1) / 1e6,
    splitMs: Number(t3 - t2) / 1e6,
    maxRssKb: process.resourceUsage().maxRSS,
    heapUsedMb: mem.heapUsed / 1048576,
    externalMb: mem.external / 1048576,
    arrayBuffersMb: mem.arrayBuffers / 1048576,
  }
}

function runChild(file, dataDir, timeoutMs) {
  const t0 = process.hrtime.bigint()
  const res = spawnSync(process.execPath, [SELF, '--probe', file, '--data-dir', dataDir], {
    encoding: 'utf8',
    env: { ...process.env, LEXVAULT_DATA_DIR: dataDir },
    maxBuffer: 16 * 1024 * 1024,
    timeout: timeoutMs,
  })
  const wallMs = Number(process.hrtime.bigint() - t0) / 1e6
  if (res.error?.code === 'ETIMEDOUT') throw new Error(`timeout after ${Math.round(timeoutMs / 1000)}s`)
  if (res.status !== 0) {
    const lines = (res.stderr || res.error?.message || '').trim().split('\n').map((l) => l.trim()).filter(Boolean)
    throw new Error(`probe failed (${res.status}): ${lines.find((l) => /error/i.test(l)) || lines[0] || 'no output'}`)
  }
  const line = res.stdout.trim().split('\n').filter(Boolean).pop()
  return { ...JSON.parse(line), wallMs }
}

// ── the measurement ────────────────────────────────────────────────────────
function measure({ sizes, runs, fixturesDir, axis = 'pages', timeoutMs = 600000, formats = FORMATS }) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-rss-'))
  process.env.LEXVAULT_DATA_DIR = dataDir
  try {
    const points = []
    const stopped = new Set()
    for (const format of formats) for (const size of sizes) {
      if (stopped.has(format)) { points.push({ format, size, axis, error: 'skipped: an earlier point in this series was unreadable' }); continue }
      const f = fixtureFor(fixturesDir, format, size, axis)
      const base = { format: f.format, size: f.size, axis: f.axis, bytes: f.bytes }
      const rs = []
      let error = null
      for (let i = 0; i < runs; i++) {
        try { rs.push(runChild(f.file, dataDir, timeoutMs)) } catch (e) { error = e.message; break }
      }
      if (error) {
        points.push({ ...base, error })
        // A text-layer file only gets harder to read when it grows, and the
        // brief says a timed-out point ends the series.
        stopped.add(f.format)
        continue
      }
      const pages = rs.map((r) => r.pages)
      if (new Set(pages).size !== 1) throw new Error(`${f.format} ${f.size}: pages differ across runs (${pages.join(',')})`)
      points.push({
        ...base,
        pages: pages[0],
        runs: rs.length,
        rssMB: stats(rs.map((r) => r.maxRssKb / 1024)),
        wallMs: stats(rs.map((r) => r.wallMs)),
        parts: rs[0].parts,
        mode: rs[0].mode,
        kind: rs[0].kind,
        readMs: stats(rs.map((r) => r.readMs)),
        mapMs: stats(rs.map((r) => r.mapMs)),
        splitMs: stats(rs.map((r) => r.splitMs)),
      })
    }
    return points
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
}

function summarize(points) {
  const out = {}
  for (const format of [...new Set(points.map((p) => p.format))]) {
    const ps = points.filter((p) => p.format === format && !p.error).sort((a, b) => a.size - b.size)
    if (!ps.length) continue
    const xy = ps.map((p) => ({ x: p.size, y: p.rssMB.median }))
    const pg = ps.map((p) => ({ pages: p.size, rssMB: p.rssMB.median }))
    out[format] = {
      slopeMBPerUnit: slope(xy),
      knee: knee(pg),
      firstAboveBudget: firstAbove(pg),
    }
  }
  return out
}

const sizeLabel = (p) => (p.axis === 'mb' ? `${p.size} MB` : `${p.size} pages`)

function printTable(points, summary) {
  console.log('| format | size | file size | peak RSS MB median (min–max) | wall ms median (min–max) | read ms | parts | mode |')
  console.log('|---|---|---|---|---|---|---|---|')
  for (const p of points) {
    if (p.error) { console.log(`| ${p.format} | ${sizeLabel(p)} | ${p.bytes ? (p.bytes / 1048576).toFixed(1) + ' MB' : '-'} | ERROR: ${p.error} | - | - | - | - |`); continue }
    const r = p.rssMB
    const w = p.wallMs
    console.log(`| ${p.format} | ${sizeLabel(p)} | ${(p.bytes / 1048576).toFixed(2)} MB | ${r.median.toFixed(1)} (${r.min.toFixed(1)}–${r.max.toFixed(1)}) | ${w.median.toFixed(0)} (${w.min.toFixed(0)}–${w.max.toFixed(0)}) | ${p.readMs.median.toFixed(0)} | ${p.parts} | ${p.mode}/${p.kind} |`)
  }
  for (const [format, s] of Object.entries(summary)) {
    console.log(`\n${format}: slope ${s.slopeMBPerUnit.toFixed(3)} MB/unit; knee ${s.knee ?? 'none'}; first above ${BUDGET_MB} MB budget: ${s.firstAboveBudget ?? 'none'}`)
  }
}

const key = (p) => `${p.format}:${p.size}${p.axis === 'mb' ? 'mb' : ''}`

function snapshot(points, runs) {
  const measured = points.filter((p) => !p.error)
  return {
    generated: new Date().toISOString(),
    host: os.hostname(),
    node: process.version,
    runs,
    budgetMB: BUDGET_MB,
    points: Object.fromEntries(measured.map((p) => [key(p), { rssMB: +p.rssMB.median.toFixed(1), wallMs: Math.round(p.wallMs.median) }])),
    unreadable: points.filter((p) => p.error).map((p) => ({ key: key(p), error: p.error })),
  }
}

/** Merge a fresh snapshot into an older one: fresh points win, unreadable entries are unioned by key (a point that became readable is dropped from unreadable). */
export function mergeSnapshots(oldSnap, freshSnap) {
  const points = { ...(oldSnap.points || {}), ...(freshSnap.points || {}) }
  const unreadable = new Map()
  for (const u of [...(oldSnap.unreadable || []), ...(freshSnap.unreadable || [])]) unreadable.set(u.key, u)
  for (const k of Object.keys(points)) unreadable.delete(k)
  return { ...oldSnap, ...freshSnap, points, unreadable: [...unreadable.values()] }
}

function check(points, snap) {
  let bad = 0
  for (const p of points) {
    const k = key(p)
    const was = snap.points?.[k]
    const budget = snap.budgetMB || BUDGET_MB
    if (p.error) {
      if (was) { bad++; console.log(`REGRESSION ${k}: unreadable now (${p.error}); snapshot had ${was.rssMB} MB`) }
      else console.log(`note ${k}: unreadable (${p.error}) - not in the snapshot`)
      continue
    }
    const now = p.rssMB.median
    if (now > budget) {
      // A point already over budget is a recorded OOM finding, not a new
      // regression - unless it grew beyond its own tolerance.
      if (was && now <= Math.max(was.rssMB * TOLERANCE, was.rssMB + FLOOR_MB)) console.log(`OVER BUDGET ${k}: ${now.toFixed(1)} MB > ${budget} MB (known, snapshot ${was.rssMB} MB)`)
      else { bad++; console.log(`REGRESSION ${k}: ${now.toFixed(1)} MB over the ${budget} MB budget (snapshot ${was?.rssMB ?? '-'} MB)`) }
      continue
    }
    const limit = was ? Math.max(was.rssMB * TOLERANCE, was.rssMB + FLOOR_MB) : budget
    if (now > limit) { bad++; console.log(`REGRESSION ${k}: ${now.toFixed(1)} MB > ${limit.toFixed(1)} MB (snapshot ${was?.rssMB ?? '-'} MB)`) }
    else console.log(`ok ${k}: ${now.toFixed(1)} MB (snapshot ${was?.rssMB ?? '-'} MB, limit ${limit.toFixed(1)} MB)`)
  }
  return bad
}

// ── CLI ────────────────────────────────────────────────────────────────────
function parseArgs(argv) {
  const o = { sizes: null, axis: 'pages', runs: 3, json: null, merge: false, check: null, fixturesDir: null, probe: null, dataDir: null, timeoutS: 600, formats: FORMATS }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const next = () => argv[++i]
    if (a === '--sizes') o.sizes = next().split(',').map(Number)
    else if (a === '--sizes-mb') { o.axis = 'mb'; o.sizes = next().split(',').map(Number) }
    else if (a === '--runs') o.runs = Number(next())
    else if (a === '--json') o.json = next()
    else if (a === '--merge') o.merge = true
    else if (a === '--check') o.check = next()
    else if (a === '--fixtures') o.fixturesDir = next()
    else if (a === '--timeout-s') o.timeoutS = Number(next())
    else if (a === '--formats') o.formats = next().split(',')
    else if (a === '--probe') o.probe = next()
    else if (a === '--data-dir') o.dataDir = next()
    else throw new Error(`unknown argument ${a}`)
  }
  if (!o.sizes) o.sizes = o.axis === 'mb' ? MB_SIZES : SIZES
  return o
}

async function main() {
  const o = parseArgs(process.argv.slice(2))
  if (o.probe) {
    if (o.dataDir) process.env.LEXVAULT_DATA_DIR = o.dataDir
    console.log(JSON.stringify(await probeWork(o.probe)))
    return 0
  }
  if (!Number.isInteger(o.runs) || o.runs < 1) { console.error('--runs must be >= 1'); return 3 }
  const fixturesDir = o.fixturesDir || fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-rss-fixtures-'))
  let points
  try {
    points = measure({ sizes: o.sizes, runs: o.runs, fixturesDir, axis: o.axis, timeoutMs: o.timeoutS * 1000, formats: o.formats })
  } catch (err) {
    console.error(`measurement failed: ${err.message}`)
    return /pages|read/.test(err.message) ? 3 : 2
  }
  const summary = summarize(points)
  printTable(points, summary)
  if (o.json) {
    const fresh = snapshot(points, o.runs)
    const merged = o.merge && fs.existsSync(o.json) ? mergeSnapshots(JSON.parse(fs.readFileSync(o.json, 'utf8')), fresh) : fresh
    fs.writeFileSync(o.json, JSON.stringify(merged, null, 2) + '\n')
    console.log(`\nsnapshot ${o.merge ? 'merged into' : 'written to'} ${o.json}`)
  }
  if (o.check) {
    const snap = JSON.parse(fs.readFileSync(o.check, 'utf8'))
    if (snap.host !== os.hostname()) console.log(`note: snapshot host ${snap.host}, this host ${os.hostname()}`)
    const bad = check(points, snap)
    console.log(bad ? `\nGATE FAILED: ${bad} point(s) over their limit` : '\nGATE PASSED')
    return bad ? 1 : 0
  }
  return 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF) {
  main().then((code) => { process.exitCode = code }).catch((err) => { console.error(err.stack || err.message); process.exitCode = 3 })
}
