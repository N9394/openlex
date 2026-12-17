'use strict'
/**
 * Parser fuzz harness — full run per the frozen preregistration
 * (state/results/9fa2a265d4d9.md, prereg sha256
 * 9e41485a1cf4fd185a56d483bbc50e67bf73431f21704e50110abac90c941f7f,
 * written before the smoke run; this harness is its full-run design).
 *
 *   node scripts/fuzz-parsers.js [--count N] [--parsers a,b] [--seed S]
 *                                [--concurrency N] [--timeout-ms N]
 *                                [--out result.json] [--fail-dir DIR]
 *
 * Defaults: 1000 mutations/parser, seed 20261213, concurrency 6,
 * per-mutation subprocess timeout 15000 ms. Exit 1 iff any FAIL.
 *
 * Design (prereg-faithful):
 *   - Every mutation runs in its own subprocess (spawned from this same
 *     file with --child <parser> [sub]); the parent feeds the mutated
 *     bytes on stdin and kills the child at the timeout. A hang or crash
 *     therefore cannot take the run down, and is recorded with its repro
 *     (parser, index, seed, operator, offset; the exact bytes are also
 *     written under --fail-dir when a FAIL occurs).
 *   - Mutation descriptors are precomputed per parser from a seeded RNG
 *     (mulberry32, stream per parser derived from --seed), so results are
 *     reproducible regardless of worker scheduling. Operators cycle
 *     control / truncate-50 / truncate-10 / zero-64 / flip-byte / append
 *     (the smoke operators), with RNG-chosen offsets/lengths.
 *   - Taxonomy: RETURNED(len) | THREW(name: msg) | TIMEOUT | CRASH.
 *     FAIL = TIMEOUT/CRASH only; RETURNED-on-corrupt is counted and
 *     recorded for contract judgement, not auto-fail (prereg). A result
 *     line counts only if the child also exits 0 with no signal and
 *     exactly one stdout line; anything else is CRASH (exit code and
 *     signal are recorded per mutation).
 *   - Corpus is grown with the repo's own writers (docx_write, xlsx_write,
 *     pdf renderPdf, lists.toICS) plus the two committed fixtures, two
 *     synthetic EML templates, and hand-written citation/config/open-name
 *     seeds — no new dependencies, no network.
 *
 * Parsers: docx (docxText), zip (readZipEntry direct), pdf (pdfText,
 * ocr:false — OCR is a separate native path), xlsx (read.js xlsxText),
 * eml (read.js readDocument .eml), citation (norm + lookup with an empty
 * data dir), calendar (providerConfig over a mutated agent-config.json;
 * readDocument on a mutated .ics name — the engine has no ICS content
 * parser, the OS calendar app opens files via openICS, whose extension
 * gate is the third calendar sub-mode).
 */

const { spawn } = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')

const SRC = path.join(__dirname, '..', 'src')
const ROOT = path.join(__dirname, '..')

// ── child mode ───────────────────────────────────────────────────────────────

async function runChild(parser, sub) {
  const chunks = []
  for await (const c of process.stdin) chunks.push(c)
  const buf = Buffer.concat(chunks)
  // Awaited write: the result line is flushed to the pipe before exit, so
  // a clean exit always implies the parent received the line.
  const emit = async (r) => { await new Promise((res) => process.stdout.write(JSON.stringify(r) + '\n', res)) }
  try {
    let len
    if (parser === 'docx') {
      len = require(path.join(SRC, 'docx_text')).docxText(buf).length
    } else if (parser === 'zip') {
      const r = require(path.join(SRC, 'docx_text')).readZipEntry(buf, sub)
      len = r ? r.length : -1
    } else if (parser === 'pdf') {
      len = (await require(path.join(SRC, 'pdf_text')).pdfText(buf, { ocr: false })).length
    } else if (parser === 'xlsx') {
      len = (await require(path.join(SRC, 'read')).xlsxText(buf)).length
    } else if (parser === 'eml') {
      const r = await require(path.join(SRC, 'read')).readDocument({ buffer: buf, name: 'fuzz.eml' }, { ocr: false })
      len = r.text.length
    } else if (parser === 'citation') {
      const { norm, lookup } = require(path.join(SRC, 'citation'))
      const s = buf.toString('utf8')
      const v = lookup('ZZ', s, s)
      len = norm(s).length + (v ? 1 : 0)
    } else if (parser === 'calendar') {
      if (sub === 'cfg') {
        len = JSON.stringify(require(path.join(SRC, 'calendar')).providerConfig()).length
      } else if (sub === 'ics') {
        const r = await require(path.join(SRC, 'read')).readDocument({ buffer: buf, name: 'fuzz.ics' }, { ocr: false })
        len = r.text.length
      } else if (sub === 'open') {
        // Structural safety: force a non-.ics name here, so openICS's
        // extension gate must reject before any exec path is reachable
        // (a mutated double suffix can never slip through).
        const name = buf.toString('utf8').slice(0, 200).replace(/(\.ics)+$/i, '') + '.fuzz-not-ics'
        if (/\.ics$/i.test(name)) throw new Error('fuzz harness error: open submode would pass the .ics gate')
        await require(path.join(SRC, 'calendar')).openICS(name)
        len = 0
      } else {
        throw new Error(`unknown calendar submode ${sub}`)
      }
    } else {
      throw new Error(`unknown parser ${parser}`)
    }
    await emit({ o: 'RETURNED', len })
  } catch (e) {
    await emit({ o: 'THREW', name: (e && e.name) || 'Error', msg: String((e && e.message) || e).slice(0, 60) })
  }
}

// ── parent mode ──────────────────────────────────────────────────────────────

/** mulberry32: tiny deterministic RNG (the prereg's seeded stream). */
function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6D2B79F5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function fnv(s) {
  let h = 2166136261
  for (const ch of s) { h ^= ch.codePointAt(0); h = Math.imul(h, 16777619) }
  return h >>> 0
}

const OPERATORS = ['control', 'truncate50', 'truncate10', 'zero64', 'flip', 'append']

/** Seed corpus, grown with the repo's own writers + committed fixtures. */
function buildSeeds() {
  const { docxBuffer } = require(path.join(SRC, 'docx_write'))
  const { xlsxBuffer } = require(path.join(SRC, 'xlsx_write'))
  const { renderPdf } = require(path.join(SRC, 'pdf'))
  const { toICS } = require(path.join(SRC, 'lists'))
  const fixture = path.join(ROOT, 'test', 'fixtures')
  const docxSeeds = [
    { name: 'fixture-hidden-white-text.docx', buf: fs.readFileSync(path.join(fixture, 'injection', 'hidden-white-text.docx')) },
    { name: 'writer-docx-text', buf: docxBuffer([{ text: 'Seed paragraph one about a lease.' }, { text: 'Second & <entity> § 901 BGB — ünïcödé.' }]) },
    { name: 'writer-docx-table', buf: docxBuffer([{ text: 'Intro' }, { table: [['Term', 'Months'], ['Lease', '24']] }]) },
  ]
  const xlsxSeeds = [
    { name: 'writer-xlsx-grid', buf: xlsxBuffer([{ name: 'Grid', rows: [['Document', 'Term'], ['a.docx', '24 months'], [42, 3.5]] }, { name: 'Second', rows: [['§', 'x & y']] }]) },
    { name: 'writer-xlsx-long', buf: xlsxBuffer([{ name: 'Long', rows: [['h'], ['x'.repeat(5000)], ['Ende']] }]) },
  ]
  const pdfSeeds = [
    { name: 'fixture-scanned-lease.pdf', buf: fs.readFileSync(path.join(fixture, 'scanned-lease.pdf')) },
    { name: 'writer-pdf-text', buf: renderPdf([{ title: 'Obligations', rows: [['§ 3', 'Acme shall deliver goods within 30 days.'], ['§ 4', 'Payment is due net 30.']] }]) },
  ]
  const emlSeeds = [
    {
      name: 'synthetic-eml-plain',
      buf: Buffer.from('From: Lawyer <a@example.com>\r\nTo: B <b@example.com>\r\nSubject: =?utf-8?Q?Lease_=C2=A7_3?=\r\nDate: Mon, 01 Dec 2026 09:00:00 +0100\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 7bit\r\n\r\nHello,\r\nplease review the lease (§ 3).\r\n', 'utf8'),
    },
    {
      name: 'synthetic-eml-multipart',
      buf: Buffer.from('From: A <a@example.com>\r\nTo: B <b@example.com>\r\nSubject: Multipart\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="BOUND"\r\n\r\n--BOUND\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\nCaf=C3=A9 opening condition.\r\n--BOUND\r\nContent-Type: text/plain; name="note.txt"\r\nContent-Disposition: attachment; filename="note.txt"\r\nContent-Transfer-Encoding: base64\r\n\r\nSGVsbG8gYXR0YWNobWVudA==\r\n--BOUND--\r\n', 'utf8'),
    },
  ]
  const icsBuf = Buffer.from(toICS({ id: 'l1', items: [{ id: 'i1', text: 'Deadline § 3', due: '2026-12-31', status: 'open', owner: 'A' }] }), 'utf8')
  const citationSeeds = ['BGB § 823', 'ABGB', 'Allgemeines Bürgerliches Gesetzbuch § 1295', 'GmbH-Gesetz § 35 — ünïcödé ☃ 12345']
    .map((s, i) => ({ name: `citation-${i}`, buf: Buffer.from(s, 'utf8') }))
  const cfgSeeds = [
    { name: 'cfg-calendar', buf: Buffer.from('{"calendar":{"enabled":true,"provider":"apple"},"depth":"x"}', 'utf8') },
    { name: 'cfg-empty-ish', buf: Buffer.from('{"calendar":null}', 'utf8') },
  ]
  return {
    docx: docxSeeds,
    // zip arm targets readZipEntry directly: docx entry on docx seeds,
    // workbook entry on xlsx seeds (sub = entry name passed to the child).
    zip: [
      ...docxSeeds.map((s) => ({ ...s, sub: 'word/document.xml' })),
      ...xlsxSeeds.map((s) => ({ ...s, sub: 'xl/workbook.xml' })),
    ],
    pdf: pdfSeeds,
    xlsx: xlsxSeeds,
    eml: emlSeeds,
    citation: citationSeeds,
    calendar: [
      ...cfgSeeds.map((s) => ({ ...s, sub: 'cfg' })),
      { name: 'writer-ics', buf: icsBuf, sub: 'ics' },
      { name: 'openics-name', buf: Buffer.from('deadline-2026.ics', 'utf8'), sub: 'open' },
    ],
  }
}

/** Build the deterministic mutation descriptor for (parser, index). */
function descriptor(rng, seeds, idx) {
  const seed = seeds[Math.floor(rng() * seeds.length) % seeds.length]
  const op = OPERATORS[idx % OPERATORS.length]
  const len = seed.buf.length
  const d = { seed, op, offset: 0, appendLen: 0, appendKind: 'zeros' }
  if (op === 'zero64') d.offset = len > 100 ? Math.floor(rng() * (len - 64)) : 0
  else if (op === 'flip') d.offset = len ? Math.floor(rng() * len) : 0
  else if (op === 'append') {
    d.appendLen = 64 + Math.floor(rng() * (1024 * 1024 - 64))
    d.appendKind = rng() < 0.5 ? 'zeros' : 'random'
  }
  return d
}

function applyMutation(d, rng) {
  const { seed, op } = d
  const buf = Buffer.from(seed.buf) // copy — seeds are reused
  switch (op) {
    case 'control': return buf
    case 'truncate50': return buf.subarray(0, Math.max(1, Math.floor(buf.length * 0.5)))
    case 'truncate10': return buf.subarray(0, Math.max(1, Math.floor(buf.length * 0.1)))
    case 'zero64': buf.fill(0, d.offset, Math.min(buf.length, d.offset + 64)); return buf
    case 'flip': if (buf.length) buf[d.offset] ^= 0xff; return buf
    case 'append': {
      const extra = d.appendKind === 'zeros' ? Buffer.alloc(d.appendLen) : Buffer.alloc(d.appendLen)
      if (d.appendKind === 'random') for (let i = 0; i < extra.length; i++) extra[i] = Math.floor(rng() * 256)
      return Buffer.concat([buf, extra])
    }
    default: return buf
  }
}

function runMutation(task, opts) {
  return new Promise((resolve) => {
    const started = Date.now()
    const args = [__filename, '--child', task.parser]
    if (task.sub) args.push(task.sub)
    const env = { ...process.env, LEXVAULT_DATA_DIR: task.dataDir || opts.dataDir }
    const child = spawn(process.execPath, args, { env, stdio: ['pipe', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    let done = false
    const finish = (r) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve({ ...r, ms: Date.now() - started })
    }
    const timer = setTimeout(() => { child.kill('SIGKILL'); finish({ outcome: 'TIMEOUT', code: null, signal: 'SIGKILL' }) }, opts.timeoutMs)
    child.stdout.on('data', (c) => {
      out += c
      // Parsers must never write to stdout; a flood means a wrong-stream
      // child — kill it so it classifies as CRASH instead of eating RAM.
      if (out.length > 65536) child.kill('SIGKILL')
    })
    child.stderr.on('data', (c) => { if (err.length < 2000) err += c })
    child.on('error', (e) => finish({ outcome: 'CRASH', code: null, signal: null, detail: `spawn: ${e.message}` }))
    child.on('close', (code, signal) => {
      const lines = out.trim().split('\n').filter(Boolean)
      // A result line counts only on a clean exit with exactly one line:
      // a crash after emit must not be masked as RETURNED/THREW.
      if (code === 0 && !signal && lines.length === 1) {
        try {
          const r = JSON.parse(lines[0])
          return finish({ outcome: r.o === 'RETURNED' ? 'RETURNED' : 'THREW', len: r.len, name: r.name, msg: r.msg, code, signal })
        } catch { /* fall through to CRASH */ }
      }
      finish({ outcome: 'CRASH', code, signal, detail: `exit=${code} signal=${signal} stdoutLines=${lines.length} stderr=${JSON.stringify(err.slice(0, 300))}` })
    })
    child.stdin.on('error', () => {})
    child.stdin.end(task.buf)
  })
}

async function main() {
  const argv = process.argv.slice(2)
  const opt = (k, dflt) => {
    const i = argv.indexOf(k)
    return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt
  }
  const count = Number(opt('--count', '1000'))
  const seed = Number(opt('--seed', '20261213'))
  const concurrency = Math.max(1, Number(opt('--concurrency', '6')))
  const timeoutMs = Number(opt('--timeout-ms', '15000'))
  const outPath = opt('--out', null)
  const failDir = opt('--fail-dir', null)
  const allParsers = ['docx', 'zip', 'pdf', 'xlsx', 'eml', 'citation', 'calendar']
  const parsers = opt('--parsers', allParsers.join(',')).split(',').map((s) => s.trim()).filter(Boolean)

  const seeds = buildSeeds()
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-fuzz-'))
  const dataDir = path.join(tmpRoot, 'data')
  fs.mkdirSync(dataDir, { recursive: true })

  // Deterministic task list: per-parser RNG stream derived from --seed.
  const tasks = []
  for (const parser of parsers) {
    const rng = mulberry32((seed ^ fnv(parser)) >>> 0)
    for (let idx = 0; idx < count; idx++) {
      const d = descriptor(rng, seeds[parser], idx)
      tasks.push({
        parser, idx, sub: d.seed.sub || null,
        seedName: d.seed.name, op: d.op, offset: d.offset,
        appendLen: d.appendLen, appendKind: d.appendKind,
        desc: d, mutated: null, dataDir: null,
      })
    }
  }

  const results = []
  const failures = []
  let cursor = 0
  let maxMs = 0
  const t0 = Date.now()

  async function worker() {
    while (true) {
      const i = cursor++
      if (i >= tasks.length) return
      const task = tasks[i]
      const rng = mulberry32((seed ^ fnv(`${task.parser}#${task.idx}`)) >>> 0)
      task.buf = applyMutation(task.desc, rng)
      if (task.parser === 'calendar' && task.sub === 'cfg') {
        task.dataDir = path.join(tmpRoot, `cfg-${task.idx}`)
        fs.mkdirSync(task.dataDir, { recursive: true })
        fs.writeFileSync(path.join(task.dataDir, 'agent-config.json'), task.buf)
      }
      const r = await runMutation(task, { timeoutMs, dataDir })
      maxMs = Math.max(maxMs, r.ms)
      const rec = {
        parser: task.parser, idx: task.idx, seed: task.seedName, op: task.op,
        offset: task.offset, appendLen: task.appendLen, inputLen: task.buf.length,
        outcome: r.outcome, code: r.code ?? null, signal: r.signal ?? null,
        ...(r.len !== undefined ? { len: r.len } : {}),
        ...(r.name ? { error: `${r.name}: ${r.msg}` } : {}),
        ...(r.detail ? { detail: r.detail } : {}), ms: r.ms,
      }
      results.push(rec)
      if (r.outcome === 'TIMEOUT' || r.outcome === 'CRASH') {
        failures.push(rec)
        if (failDir) {
          fs.mkdirSync(failDir, { recursive: true })
          fs.writeFileSync(path.join(failDir, `${task.parser}-${task.idx}.bin`), task.buf)
          rec.reproFile = path.join(failDir, `${task.parser}-${task.idx}.bin`)
        }
      }
      if (task.dataDir) fs.rmSync(task.dataDir, { recursive: true, force: true })
      task.buf = null
    }
  }

  await Promise.all(Array.from({ length: concurrency }, worker))
  const wallMs = Date.now() - t0

  // Stable artifact order (parser list order, then idx) so the JSON is
  // byte-comparable across runs apart from per-mutation timing fields.
  const orderOf = new Map(parsers.map((p, i) => [p, i]))
  const byTaskOrder = (a, b) => (orderOf.get(a.parser) - orderOf.get(b.parser)) || (a.idx - b.idx)
  results.sort(byTaskOrder)
  failures.sort(byTaskOrder)

  // Aggregate per parser and per parser×operator.
  const byParser = {}
  const byOp = {}
  for (const p of parsers) byParser[p] = { RETURNED: 0, THREW: 0, TIMEOUT: 0, CRASH: 0, total: 0 }
  for (const r of results) {
    byParser[r.parser][r.outcome]++
    byParser[r.parser].total++
    const k = `${r.parser}:${r.op}`
    byOp[k] = byOp[k] || { RETURNED: 0, THREW: 0, TIMEOUT: 0, CRASH: 0 }
    byOp[k][r.outcome]++
  }

  const summary = {
    seed, countPerParser: count, parsers, timeoutMs, concurrency,
    wallMs, maxMutationMs: maxMs, total: results.length,
    failCount: failures.length, failures, byParser, byOperator: byOp,
  }
  console.log(`parser-fuzz seed=${seed} count/parser=${count} timeout=${timeoutMs}ms concurrency=${concurrency}`)
  for (const p of parsers) {
    const b = byParser[p]
    console.log(`${p.padEnd(9)} total=${b.total} RETURNED=${b.RETURNED} THREW=${b.THREW} TIMEOUT=${b.TIMEOUT} CRASH=${b.CRASH}`)
  }
  console.log(`wall=${(wallMs / 1000).toFixed(1)}s maxMutation=${maxMs}ms FAIL=${failures.length}`)
  for (const f of failures) console.log(`FAIL ${f.parser}#${f.idx} seed=${f.seed} op=${f.op} offset=${f.offset} appendLen=${f.appendLen} -> ${f.outcome} ${f.detail || ''} ${f.reproFile || ''}`)
  if (outPath) fs.writeFileSync(outPath, JSON.stringify({ summary, results }, null, 2))
  fs.rmSync(tmpRoot, { recursive: true, force: true })
  process.exit(failures.length ? 1 : 0)
}

if (process.argv.includes('--child')) {
  const i = process.argv.indexOf('--child')
  runChild(process.argv[i + 1], process.argv[i + 2]).catch((e) => {
    process.stdout.write(JSON.stringify({ o: 'THREW', name: e.name || 'Error', msg: String(e.message || e).slice(0, 60) }) + '\n')
  })
} else {
  main().catch((e) => { console.error(e); process.exit(2) })
}
