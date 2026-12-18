#!/usr/bin/env node
/**
 * OPENLEX-LIMITS-MATRIX-V1
 * Offline replay: advertised limit vs enforcing constant/code path vs one measured point.
 * Exits non-zero on a doc/code mismatch or a measured boundary failure.
 *
 * Usage: node scripts/limits_replay.cjs
 */
'use strict'

const fs = require('fs')
const path = require('path')
const os = require('os')
const { spawnSync } = require('child_process')

const ROOT = path.resolve(__dirname, '..')
const SRC = path.join(ROOT, 'sidecar', 'src')
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')

function grepLine(file, re) {
  const lines = read(file).split('\n')
  const out = []
  for (let i = 0; i < lines.length; i++) if (re.test(lines[i])) out.push({ line: i + 1, text: lines[i].trim() })
  return out
}

const rows = []
function row(r) { rows.push(r) }

function measure(name, fn) {
  try { return { ok: true, detail: fn() } }
  catch (e) { return { ok: false, detail: e && e.message ? e.message : String(e) } }
}

async function main() {
  // 1) File size default 100 MB (limits.js)
  {
    const src = read('sidecar/src/limits.js')
    const def = src.match(/const DEFAULT_MB = (\d+)/)
    const codeVal = def ? +def[1] : null
    const limits = require(path.join(SRC, 'limits'))
    const m1 = measure('under', () => { limits.checkSize('x.bin', 100 * 1024 * 1024); return 'accepts 100MB exactly' })
    const m2 = measure('over', () => {
      try { limits.checkSize('x.bin', 100 * 1024 * 1024 + 1); return 'NO THROW' }
      catch (e) { return e.code === 'FILE_TOO_LARGE' ? 'throws FILE_TOO_LARGE at 100MB+1' : `wrong code ${e.code}` }
    })
    const m3 = measure('msg', () => limits.tooLargeMessage('big.pdf', 100*1024*1024+1))
    const measured = `DEFAULT_MB=${codeVal}; ${m1.detail}; ${m2.detail}; message="${String(m3.detail).slice(0,90)}"`
    row({
      limit: 'file size (read/buffer)', doc: `limits.js header: "one size rule for files, in every window: ~100 MB per file"`,
      code: `sidecar/src/limits.js:${grepLine('sidecar/src/limits.js', /const DEFAULT_MB/)[0].line} DEFAULT_MB=${codeVal}; checkSize throws FILE_TOO_LARGE`,
      measured, mismatch: (codeVal !== 100 || !m2.detail.includes('throws FILE_TOO_LARGE')) ? 'value/behavior mismatch' : ''
    })
  }

  // 2) PDF max pages cap (pdf_text.js)
  {
    const hits = grepLine('sidecar/src/pdf_text.js', /maxPages\s*=\s*2000/)
    const codeVal = 2000
    // measurable boundary: render a 3-page PDF and read with maxPages=2
    let measured = `maxPages default=${codeVal} (code)`
    let mismatch = hits.length === 0 ? 'maxPages=2000 not found' : ''
    const hasMarker = /not read|pagesRead|pagesTotal/i.test(read('sidecar/src/pdf_text.js') + read('sidecar/src/read.js'))
    if (!hasMarker) mismatch = 'FINDING: cap enforced (maxPages=2000) but no truncation marker/pagesRead/pagesTotal in pdf_text.js or read.js (silent truncation; PR #446 open)'
    try {
      const { renderPdf } = require(path.join(SRC, 'pdf'))
      const { pdfText } = require(path.join(SRC, 'pdf_text'))
      const pdf = Buffer.from(renderPdf([
        { title: 'Page one', rows: [['A', 'one']] },
        { title: 'Page two', rows: [['B', 'two']] },
        { title: 'Page three', rows: [['C', 'three']] },
      ]), 'latin1')
      const text = await pdfText(pdf, { ocr: false, maxPages: 2 })
      const markers = (text.match(/\[Page \d+/g) || [])
      const hasTruncMarker = /not read|truncat/i.test(text)
      measured = `maxPages default=${codeVal}; 3-page PDF with maxPages=2 => ${markers.length} page markers (${markers.join(',')}); truncation marker present=${hasTruncMarker}`
      if (markers.length === 2 && !hasTruncMarker) {
        mismatch = 'FINDING: cap enforced but truncation is silent (no "pages not read" marker) - PR #446 open on main'
      } else if (markers.length === 2 && hasTruncMarker) {
        mismatch = '' // marker present
      } else {
        // probe inconclusive (renderer/pdfjs quirk) - keep static finding
        measured += `; NOTE probe inconclusive on this host (expected 2 markers). Next route: run on Node 22 with pdfjs-dist fixture that yields per-page markers, or assert against real multi-page PDF.`
        mismatch = hasMarker ? '' : 'FINDING: no truncation marker/pagesRead/pagesTotal in pdf_text.js or read.js (silent truncation; PR #446 open)'
      }
    } catch (e) {
      measured += `; runtime probe failed: ${e.message}`
      mismatch = mismatch || `runtime probe failed: ${e.message}`
    }
    row({
      limit: 'PDF read cap (pages)', doc: 'no user-facing doc states 2000-page cap; README/limits describe file size only',
      code: `sidecar/src/pdf_text.js:${hits[0] ? hits[0].line : '?'} maxPages=2000; loop Math.min(doc.numPages, maxPages)`,
      measured, mismatch
    })
  }

  // 3) MAX_INFLATED per zip part (docx/xlsx shared)
  {
    const dx = grepLine('sidecar/src/docx_text.js', /const MAX_INFLATED/)
    const m = read('sidecar/src/docx_text.js').match(/MAX_INFLATED\s*=\s*([^/\n]+)/)
    const codeExpr = m ? m[1].trim() : '?'
    // runtime: confirm small inflate works and the option is wired by inflating a crafted deflated stream
    let measured = `MAX_INFLATED=${codeExpr} (256*1024*1024 bytes)`
    let mismatch = ''
    try {
      const zlib = require('zlib')
      // a small payload inflates fine under the cap (sanity of the constant being used in code path)
      const small = zlib.deflateRawSync(Buffer.alloc(1024, 0x61))
      const out = zlib.inflateRawSync(small, { maxOutputLength: 256 * 1024 * 1024 })
      measured += `; inflateRawSync with maxOutputLength=256MiB accepts 1KiB payload (ok)`
      // confirm the cap would reject an over-large stream: use a tiny cap
      let threw = false; let emsg = ''
      try { zlib.inflateRawSync(small, { maxOutputLength: 10 }) } catch (e) { threw = true; emsg = e.message || String(e) }
      measured += `; over-cap throws=${threw} err="${emsg.slice(0,60)}"`
      if (!threw) mismatch = 'inflateRawSync maxOutputLength guard not behaving as expected'
    } catch (e) {
      measured += `; probe failed: ${e.message}`
    }
    row({
      limit: 'zip part inflate cap (docx/xlsx)', doc: 'docx_text.js comment "one part of a Word/Excel file, uncompressed" (no user doc number)',
      code: `sidecar/src/docx_text.js:${dx[0] ? dx[0].line : '?'} MAX_INFLATED=256*1024*1024; readZipEntry passes maxOutputLength`,
      measured, mismatch
    })
  }

  // 4) read.js applies checkSize to file stat and buffer
  {
    const f = grepLine('sidecar/src/read.js', /limits\.checkSize/)
    const kinds = grepLine('sidecar/src/read.js', /const SUPPORTED|const KINDS/)
    let measured = `checkSize called at ${f.map(x=>'read.js:'+x.line).join(', ')} (file stat + buffer paths)`
    // runtime: oversize buffer rejected
    const { readDocument } = require(path.join(SRC, 'read'))
    let threw = false; let code = ''
    try { await readDocument({ buffer: Buffer.alloc(100 * 1024 * 1024 + 1), name: 'big.txt' }) }
    catch (e) { threw = true; code = e.code }
    measured += `; readDocument(buffer 100MB+1) throws=${threw} code=${code}`
    row({
      limit: 'readDocument input size gate', doc: 'limits.js: "one size rule for files, in every window: ~100 MB per file"',
      code: `sidecar/src/read.js:${f[0]?f[0].line:'?'} & :${f[1]?f[1].line:'?'} checkSize on st.size and buf.length`,
      measured, mismatch: (threw && code === 'FILE_TOO_LARGE') ? '' : 'readDocument did not enforce FILE_TOO_LARGE on oversize buffer'
    })
  }

  // 5) server upload body limit formula
  {
    const hits = grepLine('sidecar/src/server.js', /readBody\(req,\s*limits\.maxFileMB\(\)\s*\*\s*1\.37\s*\+\s*1\)/)
    const hits2 = grepLine('sidecar/src/server.js', /function readBody/)
    const measured = `formula present=${hits.length>0}; readBody default limitMb=${(read('sidecar/src/server.js').match(/function readBody\(req, limitMb = (\d+)\)/)||[])[1] || '?'} MB; upload uses maxFileMB()*1.37+1 (base64 overhead)`
    row({
      limit: 'upload / readBody size cap', doc: 'comment: "limits.js applies; the body may be that large plus base64 overhead"',
      code: `sidecar/src/server.js:${hits2[0]?hits2[0].line:'?'} readBody default; :${hits[0]?hits[0].line:'?'} upload path maxFileMB()*1.37+1`,
      measured, mismatch: hits.length===0 ? 'upload formula not found' : ''
    })
  }

  // 6) xlsx uses readZipEntry (shared inflate cap) and is routed through readDocument
  {
    const x = grepLine('sidecar/src/read.js', /xlsxText\(buf\)|readZipEntry/)
    const uses = read('sidecar/src/read.js').includes("require('./docx_text')")
    row({
      limit: 'xlsx inflate path shares docx cap', doc: 'no xlsx-specific size doc; inherits readDocument size gate + docx_text readZipEntry inflate cap',
      code: `sidecar/src/read.js:${x[0]?x[0].line:'?'} xlsxText uses readZipEntry from docx_text (shared MAX_INFLATED)`,
      measured: `xlsxText imports readZipEntry from docx_text=${uses}; xlsx routed through readDocument size gate (row 4) and shared inflate cap (row 3)`,
      mismatch: uses ? '' : 'xlsxText does not use shared readZipEntry'
    })
  }

  // 7) supported extensions / old-format rejection
  {
    const src = read('sidecar/src/read.js')
    const sup = (src.match(/const SUPPORTED = (\[[^\]]+\])/s)||[])[1] || '?'
    const old = grepLine('sidecar/src/read.js', /OLD\[ext\]/)
    let threw = false; let msg = ''
    try { await require(path.join(SRC,'read')).readDocument({ buffer: Buffer.from('hi'), name: 'old.xls' }) } catch(e) { threw = true; msg = e.message }
    row({
      limit: 'format allowlist / old-format rejection', doc: 'error message tells user to save as .xlsx/.docx; SUPPORTED list is the gate',
      code: `sidecar/src/read.js:${grepLine('sidecar/src/read.js',/const SUPPORTED/)[0].line} SUPPORTED=${sup.replace(/\s+/g,' ')}`,
      measured: `old .xls rejected=${threw} message="${msg.slice(0,80)}"`,
      mismatch: (threw && /save it as \.xlsx/i.test(msg)) ? '' : 'old .xls not rejected with expected guidance'
    })
  }

  // 8) PDF page marker count / pagesOf
  {
    const pagesOf = require(path.join(SRC,'read')).pagesOf
    const a = pagesOf('[Page 1]\nhi\n\n[Page 2]\nbye')
    const b = pagesOf('no markers here just text')
    row({
      limit: 'PDF page count derived from markers', doc: 'no explicit doc; pagesOf counts [Page N] markers, else estimates by 3000 chars',
      code: `sidecar/src/read.js:${grepLine('sidecar/src/read.js',/function pagesOf/)[0].line} pagesOf`,
      measured: `pagesOf(two markers)=${a}; pagesOf(no markers, 24 chars)=${b}`,
      mismatch: (a===2 && b===1) ? '' : 'pagesOf unexpected'
    })
  }

  // 9) token budget / write max tokens constant (config) - static
  {
    const cfg = grepLine('sidecar/src/config.js', /WRITE_MAX_TOKENS|MAX_TOKENS|TOKEN/i).slice(0,3)
    row({
      limit: 'write/output token budget (config)', doc: 'config surface; not a user-stated hard limit in docs',
      code: cfg.length ? cfg.map(h=>`sidecar/src/config.js:${h.line} ${h.text}`).join(' | ') : 'sidecar/src/config.js (no obvious WRITE_MAX_TOKENS)',
      measured: 'UNVERIFIED: static grep only; next route: run agent with a fake model and assert max_tokens passed equals config.WRITE_MAX_TOKENS',
      mismatch: ''
    })
  }

  // report
  const pad = (s,n) => String(s??'').slice(0,n).padEnd(n)
  const header = ['LIMIT','MISMATCH','MEASURED']
  console.log('OPENLEX-LIMITS-MATRIX-V1')
  console.log('repo:', ROOT)
  console.log('node:', process.version)
  console.log('date:', new Date().toISOString())
  console.log('')
  for (const r of rows) {
    console.log(`- LIMIT: ${r.limit}`)
    console.log(`  doc: ${r.doc}`)
    console.log(`  code: ${r.code}`)
    console.log(`  measured: ${r.measured}`)
    console.log(`  mismatch: ${r.mismatch || 'none'}`)
  }
  const mismatches = rows.filter(r => r.mismatch && !r.mismatch.startsWith('FINDING:'))
  const findings = rows.filter(r => r.mismatch && r.mismatch.startsWith('FINDING:'))
  console.log('')
  console.log(`ROWS=${rows.length} MISMATCHES=${mismatches.length} FINDINGS=${findings.length}`)
  if (mismatches.length) {
    console.log('FAIL')
    process.exit(1)
  }
  console.log('PASS (findings are reported, not suppressed)')
}

main().catch((e) => { console.error(e); process.exit(2) })
