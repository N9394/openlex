"use strict"
/**
 * Property / fuzz tests for document ingestion parsers (read.js, docx_text.js,
 * pdf_text.js) and the date/citation helpers (workflows.js).
 *
 * Goal (autolab item #3): ingestion must never hang, crash the process, or
 * leak an internal RangeError on malformed / truncated input. It may throw a
 * clean Error, or return best-effort text.
 *
 * Deterministic: seeded PRNG (mulberry32), fixed seeds, no network, no new
 * deps. Same inputs every run; failures print seed + case index to reproduce.
 *
 * Run: node --test test/read_fuzz.test.js
 *
 * Findings (first run, all fixed — regressions locked by the tests above):
 *   1. readZipEntry leaked an internal RangeError on crafted DOCX/XLSX
 *      (out-of-range central-directory / local-header offsets). Now bounds-
 *      checked in docx_text.js and fails with "corrupt zip directory".
 *   2. canonicalDates was not idempotent (⟦2026-03-01⟧ → ⟦⟦2026-03-01⟧⟧);
 *      existing canonical tokens are now protected across a re-run.
 *   3. datesInText emitted "2026-10-00" for a day-0 match (its ok() treated
 *      day 0 / "0" as "no day given"); day must now be >= 1 when present.
 * Robustness confirmed: HTML/RTF transforms, EML dispatch, and pdf.js all
 * fail fast (clean Error, no hang) on truncated/mutated input.
 */

const test = require('node:test')
const assert = require('assert')

const read = require('../src/read')
const docx = require('../src/docx_text')
const wf = require('../src/workflows')

// ── seeded PRNG ────────────────────────────────────────────────────────────
function mulberry32(seed) {
  let a = seed >>> 0
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
function randInt(rng, n) { return Math.floor(rng() * n) }
function pick(rng, arr) { return arr[randInt(rng, arr.length)] }

const ALPHA = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 \n\t.,;:!?§$€%-_/()[]{}<>*&'
function randString(rng, maxLen) {
  const n = randInt(rng, maxLen + 1)
  let s = ''
  for (let i = 0; i < n; i++) s += ALPHA[randInt(rng, ALPHA.length)]
  return s
}
function mutate(rng, s) {
  if (!s) return s
  const ops = 1 + randInt(rng, 4)
  let out = s
  for (let i = 0; i < ops; i++) {
    const op = randInt(rng, 5)
    if (!out.length) break
    const pos = randInt(rng, out.length + 1)
    if (op === 0) out = out.slice(0, pos) + pick(rng, ['<', '>', '{', '}', '\\', '\u0000', '&#x', '&unknown;', '</script>', '{\\*', '%PDF']) + out.slice(pos)
    else if (op === 1) out = out.slice(0, pos) + out.slice(pos + 1)
    else if (op === 2) out = out.slice(0, pos) + out.slice(Math.max(0, pos - 5), pos) + out.slice(pos)
    else if (op === 3) out = out.slice(0, Math.floor(out.length * rng()))
    else out = out.slice(0, pos) + pick(rng, ['\n\n', '\u0000', 'é'.repeat(20), 'x'.repeat(200)]) + out.slice(pos)
  }
  return out
}
function randBytes(rng, maxLen) {
  const n = randInt(rng, maxLen + 1)
  const b = Buffer.alloc(n)
  for (let i = 0; i < n; i++) b[i] = randInt(rng, 256)
  return b
}

// ── 1. Pure text parsers: HTML + RTF ───────────────────────────────────────
test('fuzz: htmlText never throws / hangs on mutated HTML', () => {
  const rng = mulberry32(0xfeed01)
  const seeds = [
    '<html><head><title>t</title><script>var x=1</script></head><body><p>Hello &amp; goodbye</p><br><div>World</div></body></html>',
    '<p>§ 5 Liability shall not exceed EUR 1,000,000. Termination on 30 days notice.</p>',
    '<script>unclosed', '<style>a{color:red}', '&#x41;&#66;&#xZZ;', '<div>'.repeat(200),
    '&nbsp;&quot;&#65;&#x1F600;', '<table><tr><td>a</td><td>b</td></tr></table>',
  ]
  for (let i = 0; i < 600; i++) {
    const input = mutate(rng, pick(rng, seeds)) + randString(rng, 200)
    const t0 = Date.now()
    let out
    assert.doesNotThrow(() => { out = read.htmlText(input) }, `case ${i} seed-input=${JSON.stringify(input.slice(0, 120))}`)
    assert.strictEqual(typeof out, 'string', `case ${i} must return string`)
    const dt = Date.now() - t0
    assert.ok(dt < 500, `htmlText case ${i} took ${dt}ms (possible hang/block) input=${JSON.stringify(input.slice(0, 200))}`)
  }
})

test('fuzz: rtfText never throws / hangs on mutated RTF', () => {
  const rng = mulberry32(0xfeed02)
  const seeds = [
    '{\\rtf1\\ansi\\deff0 {\\fonttbl {\\f0 Arial;}} \\f0 Hello \\par World}',
    '{\\rtf1\\ansi Liability shall not exceed EUR 1,000,000.\\par}',
    '{\\*\\generator Riched20}', '\\u252?\\\'e9', '{'.repeat(50), '}'.repeat(50),
  ]
  for (let i = 0; i < 600; i++) {
    const input = mutate(rng, pick(rng, seeds)) + randString(rng, 200)
    const t0 = Date.now()
    let out
    assert.doesNotThrow(() => { out = read.rtfText(input) }, `case ${i} seed-input=${JSON.stringify(input.slice(0, 120))}`)
    assert.strictEqual(typeof out, 'string', `case ${i} must return string`)
    const dt = Date.now() - t0
    assert.ok(dt < 500, `rtfText case ${i} took ${dt}ms input=${JSON.stringify(input.slice(0, 200))}`)
  }
})

// ── 2. Zip-based parsers: DOCX / XLSX ──────────────────────────────────────
function fakeZip(rng) {
  // A buffer that looks vaguely like a zip: EOCD signature at a random spot,
  // random counts/offsets/names. The parser must not walk out of bounds.
  const len = 100 + randInt(rng, 400)
  const b = Buffer.alloc(len)
  for (let i = 0; i < len; i++) b[i] = randInt(rng, 256)
  if (rng() < 0.7) {
    const pos = randInt(rng, Math.max(1, len - 22))
    b.writeUInt32LE(0x06054b50, pos)
    b.writeUInt16LE(randInt(rng, 5), pos + 10) // entry count
    b.writeUInt32LE(randInt(rng, len + 500), pos + 16) // offset
  }
  return b
}

test('fuzz: readZipEntry / docxText fail cleanly on malformed zips (no RangeError leak)', () => {
  const rng = mulberry32(0xfeed03)
  for (let i = 0; i < 400; i++) {
    const buf = rng() < 0.5 ? fakeZip(rng) : randBytes(rng, 512)
    const t0 = Date.now()
    try {
      docx.readZipEntry(buf, 'word/document.xml')
    } catch (e) {
      // Clean errors only: the caller (readDocument) surfaces these as
      // user-facing "cannot read" messages. A RangeError would mean the
      // parser walked out of bounds.
      assert.notStrictEqual(e.constructor.name, 'RangeError', `case ${i} leaked RangeError: ${e.message}`)
      assert.ok(e instanceof Error, `case ${i} must throw Error`)
    }
    assert.ok(Date.now() - t0 < 500, `readZipEntry case ${i} slow`)

    // docxText must also fail cleanly (or succeed) — never RangeError.
    try {
      docx.docxText(buf)
    } catch (e) {
      assert.notStrictEqual(e.constructor.name, 'RangeError', `docxText case ${i} leaked RangeError: ${e.message}`)
    }
  }
})

test('readZipEntry rejects central/data spans past EOF as corrupt (no silent clamp)', () => {
  const corrupt = (e) => e instanceof Error && !(e instanceof RangeError) && /corrupt zip directory/.test(e.message)
  const eocd = (cdSize, cdOffset) => {
    const b = Buffer.alloc(22)
    b.writeUInt32LE(0x06054b50, 0)
    b.writeUInt16LE(1, 8)
    b.writeUInt16LE(1, 10)
    b.writeUInt32LE(cdSize, 12)
    b.writeUInt32LE(cdOffset, 16)
    return b
  }

  // Central-record span: nameLen claims bytes far past EOF.
  const cen = Buffer.alloc(46)
  cen.writeUInt32LE(0x02014b50, 0)
  cen.writeUInt16LE(5000, 28)
  assert.throws(
    () => docx.readZipEntry(Buffer.concat([cen, eocd(46, 0)]), 'word/document.xml'),
    corrupt
  )

  // Data span: valid local header, but compSize runs far past EOF. Without
  // the span guard subarray() would silently clamp and return wrong bytes.
  const name = Buffer.from('word/document.xml')
  const local = Buffer.alloc(30)
  local.writeUInt32LE(0x04034b50, 0)
  local.writeUInt16LE(name.length, 26)
  const cen2 = Buffer.alloc(46)
  cen2.writeUInt32LE(0x02014b50, 0)
  cen2.writeUInt32LE(9999, 20)
  cen2.writeUInt32LE(9999, 24)
  cen2.writeUInt16LE(name.length, 28)
  const buf = Buffer.concat([local, name, cen2, name, eocd(46 + name.length, 30 + name.length)])
  assert.throws(() => docx.readZipEntry(buf, 'word/document.xml'), corrupt)
})

test('fuzz: truncated / mutated zips never hang readZipEntry', () => {
  const rng = mulberry32(0xfeed04)
  // A minimal valid empty zip (22-byte EOCD, 0 entries) to truncate/mutate.
  const base = Buffer.alloc(22)
  base.writeUInt32LE(0x06054b50, 0)
  base.writeUInt16LE(0, 10)
  base.writeUInt32LE(0, 16)
  for (let i = 0; i < 300; i++) {
    let buf = Buffer.from(base)
    // random truncation
    if (rng() < 0.5) buf = buf.subarray(0, randInt(rng, buf.length + 1))
    // random byte flips
    const flips = randInt(rng, 4)
    for (let f = 0; f < flips && buf.length; f++) buf[randInt(rng, buf.length)] = randInt(rng, 256)
    const t0 = Date.now()
    try { docx.readZipEntry(Buffer.from(buf), 'word/document.xml') } catch (e) {
      assert.notStrictEqual(e.constructor.name, 'RangeError', `case ${i} RangeError: ${e.message}`)
    }
    assert.ok(Date.now() - t0 < 500, `case ${i} slow`)
  }
})

test('fuzz: xlsxText fails cleanly on non-zip / malformed buffers', async () => {
  const rng = mulberry32(0xfeed05)
  for (let i = 0; i < 200; i++) {
    const buf = rng() < 0.5 ? randBytes(rng, 1024) : fakeZip(rng)
    try {
      await read.xlsxText(buf)
    } catch (e) {
      assert.ok(e instanceof Error, `case ${i} type`)
      assert.notStrictEqual(e.constructor.name, 'RangeError', `xlsxText case ${i} leaked RangeError: ${e.message}`)
    }
  }
})

test('fuzz: xmlToText handles pathological entities', () => {
  const rng = mulberry32(0xfeed06)
  for (let i = 0; i < 300; i++) {
    const input = mutate(rng, '<w:p><w:t>&amp;&#65;&#x41;&#xZZ;&unknown;</w:t></w:p>') + randString(rng, 100)
    let out
    assert.doesNotThrow(() => { out = docx.xmlToText(input) }, `case ${i}`)
    assert.strictEqual(typeof out, 'string')
  }
})

// ── 3. readDocument dispatch: EML / HTML / RTF / DOCX / XLSX / text ───────
test('fuzz: readDocument never leaks RangeError / hangs on mutated buffers', async () => {
  const rng = mulberry32(0xfeed07)
  const names = ['memo.eml', 'page.html', 'note.rtf', 'doc.docx', 'sheet.xlsx', 'plain.txt', 'data.unknown', 'old.doc']
  const seeds = {
    'memo.eml': Buffer.from('From: a@example.com\r\nSubject: Test\r\n\r\nHello body\r\n', 'latin1'),
    'page.html': Buffer.from('<p>Hello &amp; welcome</p>', 'utf8'),
    'note.rtf': Buffer.from('{\\rtf1 Hello\\par}', 'latin1'),
    'doc.docx': Buffer.from('PK\x03\x04 fake', 'latin1'),
    'sheet.xlsx': Buffer.from('PK\x03\x04 fake', 'latin1'),
    'plain.txt': Buffer.from('plain text here', 'utf8'),
  }
  for (let i = 0; i < 300; i++) {
    const name = pick(rng, names)
    let buf
    const seed = seeds[name]
    if (seed && rng() < 0.7) {
      // mutate bytes
      buf = Buffer.from(seed)
      const flips = 1 + randInt(rng, 8)
      for (let f = 0; f < flips && buf.length; f++) buf[randInt(rng, buf.length)] = randInt(rng, 256)
      if (rng() < 0.4 && buf.length > 1) buf = buf.subarray(0, randInt(rng, buf.length))
    } else {
      buf = randBytes(rng, 1024)
    }
    const t0 = Date.now()
    try {
      const r = await read.readDocument({ buffer: Buffer.from(buf), name }, { ocr: false })
      assert.strictEqual(typeof r.text, 'string', `case ${i} (${name}) text type`)
      assert.strictEqual(r.chars, r.text.length, `case ${i} (${name}) chars`)
    } catch (e) {
      assert.ok(e instanceof Error, `case ${i} (${name}) error type`)
      assert.notStrictEqual(e.constructor.name, 'RangeError', `case ${i} (${name}) leaked RangeError: ${e.message}`)
      assert.ok(e.message && e.message.length > 0, `case ${i} (${name}) empty error message`)
    }
    assert.ok(Date.now() - t0 < 1500, `readDocument case ${i} (${name}) took ${Date.now() - t0}ms (possible hang)`)
  }
})

test('fuzz: readDocument rejects old/binary formats with UNSUPPORTED (no crash)', async () => {
  for (const name of ['a.doc', 'a.xls', 'a.msg', 'a.pages']) {
    await assert.rejects(
      read.readDocument({ buffer: Buffer.from('whatever'), name }),
      (e) => e.code === 'UNSUPPORTED',
      `${name} must be UNSUPPORTED`
    )
  }
  // Binary NUL in a .txt is rejected, not silently mangled.
  await assert.rejects(
    read.readDocument({ buffer: Buffer.from([0x41, 0x00, 0x42]), name: 'bin.txt' }),
    (e) => e.code === 'UNSUPPORTED'
  )
  // Empty buffer does not crash any parser path.
  for (const name of ['e.html', 'e.rtf', 'e.txt']) {
    const r = await read.readDocument({ buffer: Buffer.alloc(0), name }, { ocr: false })
    assert.strictEqual(typeof r.text, 'string', `${name} empty`)
  }
  // Empty .eml is malformed -> coded UNREADABLE (not a silent empty result).
  await assert.rejects(
    read.readDocument({ buffer: Buffer.alloc(0), name: 'e.eml' }, { ocr: false }),
    (e) => e.code === 'UNREADABLE'
  )
})

// ── 4. PDF: truncated/corrupted ────────────────────────────────────────────
test('fuzz: pdfText fails cleanly (no hang) on truncated/corrupted PDFs', async () => {
  const rng = mulberry32(0xfeed08)
  const pdf = require('../src/pdf_text')
  const cases = [
    Buffer.from('%PDF-1.4 truncated'),
    Buffer.from('not a pdf'),
    Buffer.alloc(0),
    Buffer.from([0x25, 0x50, 0x44, 0x46]),
  ]
  for (let i = 0; i < cases.length + 30; i++) {
    let buf
    if (i < cases.length) buf = cases[i]
    else {
      const base = Buffer.from('%PDF-1.4\n' + '1 0 obj\n<<>>\nendobj\n'.repeat(20))
      buf = Buffer.from(base)
      const flips = 1 + randInt(rng, 10)
      for (let f = 0; f < flips; f++) buf[randInt(rng, buf.length)] = randInt(rng, 256)
      if (rng() < 0.5) buf = buf.subarray(0, randInt(rng, buf.length + 1))
    }
    const t0 = Date.now()
    try {
      const txt = await pdf.pdfText(buf, { ocr: false })
      assert.strictEqual(typeof txt, 'string')
    } catch (e) {
      assert.ok(e instanceof Error, `pdf case ${i} error type`)
      assert.ok(e.message.length > 0, `pdf case ${i} empty message`)
    }
    assert.ok(Date.now() - t0 < 5000, `pdf case ${i} took ${Date.now() - t0}ms`)
  }
})

// ── 5. Date / citation helpers ─────────────────────────────────────────────
test('property: parseDate accepts only real calendar dates', () => {
  // Valid
  assert.deepStrictEqual(wf.parseDate('2024-02-29')?.display, '2024-02-29') // leap year
  assert.strictEqual(wf.parseDate('2023-02-29'), null) // non-leap
  assert.strictEqual(wf.parseDate('2024-04-31'), null) // April has 30 days
  assert.strictEqual(wf.parseDate('1899-12-31'), null) // out of range
  assert.strictEqual(wf.parseDate('2201-01-01'), null)
  assert.strictEqual(wf.parseDate('2024-13-01'), null)
  assert.strictEqual(wf.parseDate('2024-00-10'), null)
  assert.strictEqual(wf.parseDate('2024-02-00'), null)
  assert.strictEqual(wf.parseDate(''), null)
  assert.strictEqual(wf.parseDate(null), null)
  assert.strictEqual(wf.parseDate('not-a-date'), null)
  assert.strictEqual(wf.parseDate('2024-2-9'), null) // strict YYYY-MM-DD only
})

test('fuzz: parseDate never throws on mutated strings', () => {
  const rng = mulberry32(0xfeed09)
  for (let i = 0; i < 500; i++) {
    const s = mutate(rng, '2024-01-15') + (rng() < 0.3 ? randString(rng, 20) : '')
    assert.doesNotThrow(() => wf.parseDate(s), `case ${i} s=${JSON.stringify(s)}`)
    const r = wf.parseDate(s)
    if (r) {
      // Any accepted date must re-parse identically (idempotent display form).
      assert.deepStrictEqual(wf.parseDate(r.display)?.display, r.display, `case ${i} round-trip ${s}`)
    }
  }
})

test('property: datesInText finds only real dates in real quotes', () => {
  const found = wf.datesInText('Signed on 30 October 2026, payable 1.11.2026, iso 2026-10-30.')
  assert.ok(found.includes('2026-10-30'), `expected 2026-10-30 in ${JSON.stringify(found)}`)
  assert.ok(found.includes('2026-11-01'), `expected 2026-11-01 in ${JSON.stringify(found)}`)
  // Invalid calendar dates are never returned.
  assert.deepStrictEqual(wf.datesInText('due 31.02.2026 and 2026-02-30'), [])
  assert.deepStrictEqual(wf.datesInText('no dates here'), [])
})

test('fuzz: datesInText / canonicalDates never throw and only emit valid dates', () => {
  const rng = mulberry32(0xfeed10)
  const seeds = [
    'on 1 March 2026 and 30.10.2026 and 2026-10-30',
    'Событие 15 ноября 2025; deadline 2025-11-15',
    'am 1. März 2026, zahlbar bis 30. Oktober 2026',
  ]
  for (let i = 0; i < 400; i++) {
    const s = mutate(rng, pick(rng, seeds)) + randString(rng, 100)
    let found, canon
    assert.doesNotThrow(() => { found = wf.datesInText(s) }, `datesInText case ${i}`)
    assert.doesNotThrow(() => { canon = wf.canonicalDates(s) }, `canonicalDates case ${i}`)
    for (const d of found) {
      const p = wf.parseDate(d)
      assert.ok(p, `datesInText case ${i} emitted invalid ${d} from ${JSON.stringify(s.slice(0, 120))}`)
    }
    // Canonical form is stable under re-application.
    assert.strictEqual(wf.canonicalDates(canon), canon, `canonicalDates case ${i} not idempotent: ${JSON.stringify(s.slice(0, 120))}`)
  }
})

test('property: quoteInSource requires verbatim (normalised) presence', () => {
  const src = 'This agreement is governed by Austrian law. Exclusive jurisdiction: courts of Vienna.'
  assert.strictEqual(wf.quoteInSource('governed by Austrian law', src), true)
  assert.strictEqual(wf.quoteInSource('GOVERNED BY AUSTRIAN LAW', src), true) // case-insensitive via norm
  assert.strictEqual(wf.quoteInSource('governed by German law', src), false)
  assert.strictEqual(wf.quoteInSource('short', src), false) // <8 normalised chars
  assert.strictEqual(wf.quoteInSource('', src), false)
  // Ellipsis: all pieces must appear in order.
  assert.strictEqual(wf.quoteInSource('governed by Austrian law … courts of Vienna', src), true)
  assert.strictEqual(wf.quoteInSource('courts of Vienna … governed by Austrian law', src), false)
})

test('fuzz: quoteInSource never throws', () => {
  const rng = mulberry32(0xfeed11)
  for (let i = 0; i < 300; i++) {
    const q = mutate(rng, 'governed by Austrian law') + randString(rng, 50)
    const s = mutate(rng, 'This agreement is governed by Austrian law.') + randString(rng, 50)
    assert.doesNotThrow(() => wf.quoteInSource(q, s), `case ${i}`)
    assert.doesNotThrow(() => wf.quoteInSource(null, s), `null quote case ${i}`)
    assert.doesNotThrow(() => wf.quoteInSource(q, null), `null source case ${i}`)
  }
})
