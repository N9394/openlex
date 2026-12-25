"use strict"
/**
 * Direct unit tests for the pure/rendering surfaces of the three chat tools
 * that previously had only tools.test.js as a direct test incidence
 * (census 9f2774245d22): draft (cleanText, current, get guards, fill
 * longest-first, edit, list), investigate (questionFor presets, PRESETS,
 * brief, reportOf, id guards, handle routes) and diligence (optionsFor,
 * COLUMNS/TIERS/CATEGORIES/EXPECTED invariants, brief, reportOf, id
 * guards). The fake-model loop behaviour stays in tools.test.js; this file
 * pins the deterministic halves offline. No model calls, no network.
 *
 *   node --test test/tools_trio_pure.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-trio-'))
process.env.LEXVAULT_DATA_DIR = DATA

const draft = require('../src/draft')
const inv = require('../src/investigate')
const dd = require('../src/diligence')

test.after(() => { fs.rmSync(DATA, { recursive: true, force: true }) })

// ── draft: cleanText ─────────────────────────────────────────────────────
test('draft cleanText: strips think blocks and empty input', () => {
  assert.strictEqual(draft.cleanText(null), '')
  assert.strictEqual(draft.cleanText(''), '')
  assert.strictEqual(draft.cleanText('<think>secret reasoning</think>\nReal text.'), 'Real text.')
  assert.strictEqual(draft.cleanText('  padded text  '), 'padded text')
})

test('draft cleanText: unwraps a dominant fence, keeps a minor one', () => {
  // Dominant: inner text is >60% of the reply. (A short body under 60% stays fenced.)
  assert.strictEqual(draft.cleanText('```markdown\n# Title\nBody words here and then some more words follow.\n```'), '# Title\nBody words here and then some more words follow.')
  const minor = 'Intro sentence.\n```\ncode\n```\nTrailing words follow.'
  assert.strictEqual(draft.cleanText(minor), minor)
})

test('draft cleanText: strips the "here is" lead-in (EN + DE)', () => {
  assert.strictEqual(draft.cleanText('Here is the draft:\n\nDear Sir,'), 'Dear Sir,')
  assert.strictEqual(draft.cleanText('Hier ist der Entwurf:\nSehr geehrte Damen und Herren,'), 'Sehr geehrte Damen und Herren,')
  assert.strictEqual(draft.cleanText("Here's your text:\nBody."), 'Body.')
})

// ── draft: disk-backed pure ops (seeded fixtures, no model) ──────────────
function seedDraft(id, text, extra = {}) {
  const d = {
    kind: 'draft', id, matterId: null, title: 'Seed', instruction: '',
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    versions: [{ n: 1, text, note: 'first draft', at: '2026-01-01T00:00:00.000Z' }],
    variables: null, checks: [], ...extra,
  }
  fs.mkdirSync(draft.DIR, { recursive: true })
  fs.writeFileSync(path.join(draft.DIR, `${id}.json`), JSON.stringify(d))
  return d
}

test('draft current/get: last version wins; bad and missing ids are "unknown draft"', () => {
  const d = seedDraft('dr_0123456789abcdef', 'v1 text')
  assert.strictEqual(draft.current(d), 'v1 text')
  d.versions.push({ n: 2, text: 'v2 text', note: 'x', at: '2026-01-02T00:00:00.000Z' })
  assert.strictEqual(draft.current(d), 'v2 text')
  assert.throws(() => draft.get('not-a-draft'), /unknown draft/)
  assert.throws(() => draft.get(null), /unknown draft/)
  assert.throws(() => draft.get('dr_ffffffffffffffff'), /unknown draft/)
})

test('draft fill: longest value first, every occurrence replaced, variables updated', () => {
  seedDraft('dr_1111111111111111', 'Alpha GmbH rents from Alpha. Alpha GmbH pays.', {
    variables: [
      { name: 'Company', value: 'Alpha GmbH', occurrences: 2 },
      { name: 'Other', value: 'Alpha', occurrences: 3 },
    ],
  })
  const out = draft.fill('dr_1111111111111111', { values: { Alpha: 'Beta', 'Alpha GmbH': 'Gamma' } })
  assert.strictEqual(draft.current(out), 'Gamma rents from Beta. Gamma pays.')
  assert.strictEqual(out.versions.length, 2)
  assert.strictEqual(out.versions[1].note, '3 fill-ins replaced')
  const byValue = Object.fromEntries(out.variables.map((v) => [v.value, v]))
  assert.deepStrictEqual({ filled: byValue.Gamma.filled, n: byValue.Gamma.occurrences }, { filled: true, n: 2 })
  assert.deepStrictEqual({ filled: byValue.Beta.filled, n: byValue.Beta.occurrences }, { filled: true, n: 1 })
})

test('draft fill: nothing replaced is an error, blank/same values are ignored', () => {
  seedDraft('dr_2222222222222222', 'Some text.')
  assert.throws(() => draft.fill('dr_2222222222222222', { values: { Absent: 'New' } }), /nothing to fill in/)
  assert.throws(() => draft.fill('dr_2222222222222222', { values: { Some: '  ', text: 'text' } }), /nothing to fill in/)
})

test('draft edit: same text is a no-op, new text appends a version', () => {
  seedDraft('dr_3333333333333333', 'Original.')
  const same = draft.edit('dr_3333333333333333', { text: 'Original.' })
  assert.strictEqual(same.versions.length, 1)
  const changed = draft.edit('dr_3333333333333333', { text: 'Changed.' })
  assert.strictEqual(changed.versions.length, 2)
  assert.strictEqual(changed.versions[1].note, 'edited by hand')
  assert.strictEqual(draft.current(changed), 'Changed.')
})

test('draft list: newest first, matter filter, corrupt and non-json files ignored', () => {
  const mk = (id, matterId, updatedAt, versions) => seedDraft(id, 't', { matterId, updatedAt, versions: Array.from({ length: versions }, (_, i) => ({ n: i + 1, text: 't', note: '', at: updatedAt })) })
  mk('dr_aaaaaaaaaaaaaaaa', 'm1', '2026-01-02T00:00:00.000Z', 2)
  mk('dr_bbbbbbbbbbbbbbbb', 'm2', '2026-01-03T00:00:00.000Z', 1)
  mk('dr_cccccccccccccccc', null, '2026-01-04T00:00:00.000Z', 3)
  fs.writeFileSync(path.join(draft.DIR, 'broken.json'), '{not json')
  fs.writeFileSync(path.join(draft.DIR, 'notes.txt'), 'ignore me')
  // Other tests in this file seed the same DIR, so assert on the seeded subsequence.
  const mine = new Set(['dr_aaaaaaaaaaaaaaaa', 'dr_bbbbbbbbbbbbbbbb', 'dr_cccccccccccccccc'])
  assert.deepStrictEqual(draft.list().map((d) => d.id).filter((id) => mine.has(id)), ['dr_cccccccccccccccc', 'dr_bbbbbbbbbbbbbbbb', 'dr_aaaaaaaaaaaaaaaa'])
  assert.deepStrictEqual(draft.list('m1').map((d) => [d.id, d.versions]), [['dr_aaaaaaaaaaaaaaaa', 2]])
  const unfiled = draft.list(null).map((d) => d.id)
  assert.ok(unfiled.includes('dr_cccccccccccccccc') && !unfiled.includes('dr_aaaaaaaaaaaaaaaa') && !unfiled.includes('dr_bbbbbbbbbbbbbbbb'))
})

// ── investigate: questionFor / PRESETS ───────────────────────────────────
test('investigate questionFor: preset words in EN and DE, case-insensitive', () => {
  assert.deepStrictEqual(inv.questionFor('liability', 'en'), { question: inv.PRESETS.liability.en, preset: 'liability' })
  assert.deepStrictEqual(inv.questionFor('haftung', 'de'), { question: inv.PRESETS.liability.de, preset: 'liability' })
  assert.deepStrictEqual(inv.questionFor('haftung', 'en'), { question: inv.PRESETS.liability.en, preset: 'liability' })
  assert.deepStrictEqual(inv.questionFor('KÜNDIGUNG', 'de'), { question: inv.PRESETS.exit.de, preset: 'exit' })
  assert.deepStrictEqual(inv.questionFor('Termination', 'en'), { question: inv.PRESETS.exit.en, preset: 'exit' })
  assert.deepStrictEqual(inv.questionFor('  advantages  ', 'en'), { question: inv.PRESETS.advantages.en, preset: 'advantages' })
  assert.deepStrictEqual(inv.questionFor('exit', 'de-AT'), { question: inv.PRESETS.exit.de, preset: 'exit' })
})

test('investigate questionFor: own question passes through (trimmed, capped)', () => {
  assert.deepStrictEqual(inv.questionFor('Who is liable for damages?', 'en'), { question: 'Who is liable for damages?', preset: null })
  assert.deepStrictEqual(inv.questionFor('', 'de'), { question: '', preset: null })
  assert.deepStrictEqual(inv.questionFor(null), { question: '', preset: null })
  assert.strictEqual(inv.questionFor('x'.repeat(1005)).question.length, 1000)
})

test('investigate PRESETS: exactly the four questions, both languages', () => {
  assert.deepStrictEqual(Object.keys(inv.PRESETS).sort(), ['advantages', 'exit', 'liability', 'obligations'])
  for (const p of Object.values(inv.PRESETS)) {
    assert.ok(p.en.length > 20 && p.de.length > 20, 'both languages present')
    assert.notStrictEqual(p.en, p.de)
  }
})

// ── investigate: brief / reportOf ────────────────────────────────────────
function invFixture() {
  return {
    language: 'en', question: 'Who is liable?', createdAt: '2026-12-01T10:00:00.000Z',
    comparison: {
      answer: 'The tenant is liable without cap.', favourable: 'Tenant-favourable cap.',
      common: [{ point: 'Both documents name Vienna law', documents: ['a.txt'] }],
      conflicts: [
        { topic: 'Cap', detail: '10k vs none', documents: ['a.txt', 'b.txt'] },
        { topic: 'Term', detail: '', documents: [] },
        { topic: 'Forum', detail: 'arbitration', documents: [] },
        { topic: 'Extra', detail: 'fourth conflict', documents: [] },
      ],
      gaps: [],
    },
    documents: [
      {
        name: 'a.txt', relevant: true, summary: 'Lease summary.',
        findings: [{ level: 'high', kind: 'risk', title: 'Unlimited liability', detail: 'No cap.', location: { text: '§ 4' }, quote: 'liable for all damage', sources: [{ title: 'ABGB', section: '§ 1313' }] }],
      },
      { name: 'b.txt', relevant: false, summary: '', findings: [] },
    ],
    removed: [{ text: 'Unsupported claim', note: 'no quote' }],
    skipped: [{ name: 'c.txt', note: 'unreadable' }],
    stats: { documents: 2, relevant: 1, verified: 5, dropped: 1, lawSearches: 2, checked: 4, removed: 1 },
  }
}

test('investigate brief: answer, at most three conflicts, counts line', () => {
  const lines = inv.brief(invFixture()).split('\n')
  assert.strictEqual(lines[0], 'Investigation: Who is liable?')
  assert.strictEqual(lines[1], 'The tenant is liable without cap.')
  assert.deepStrictEqual(lines.slice(2, 5), ['- differs: Cap — 10k vs none', '- differs: Term', '- differs: Forum — arbitration'])
  assert.strictEqual(lines[5], '2 documents · 5 quoted findings · 1 statements removed by the check')
  assert.strictEqual(lines.length, 6)
  const empty = invFixture(); empty.comparison.answer = ''
  assert.strictEqual(inv.brief(empty).split('\n')[1], '(nothing found)')
})

test('investigate reportOf (EN): sections, finding table, checks, csv', () => {
  const r = inv.reportOf(invFixture())
  assert.strictEqual(r.title, 'Investigation: Who is liable?')
  assert.strictEqual(r.subtitle, '2026-12-01 · 2 documents')
  assert.deepStrictEqual(r.sections.map((s) => s.title), ['Answer', 'Across the documents', 'Document: a.txt', 'Document: b.txt', 'How this was checked'])
  assert.deepStrictEqual(r.sections[0].text, ['**Question:** Who is liable?', 'The tenant is liable without cap.', '**More favourable or riskier:** Tenant-favourable cap.'])
  assert.match(r.sections[1].text.join('\n'), /#### What the documents share\n- Both documents name Vienna law \(a\.txt\)/)
  assert.match(r.sections[1].text.join('\n'), /- \*\*Cap:\*\* 10k vs none \(a\.txt, b\.txt\)/)
  assert.deepStrictEqual(r.sections[2].table, [['Finding', 'What it means', 'Where', 'Quote', 'Law'], ['HIGH · Unlimited liability', 'No cap.', '§ 4', '"liable for all damage"', 'ABGB § 1313']])
  assert.deepStrictEqual(r.sections[3].text, ['Nothing in this document answers the question.'])
  assert.strictEqual(r.sections[3].table, undefined)
  const checks = r.sections[4].text
  assert.match(checks, /- 2 documents, 1 with something on the question\./)
  assert.match(checks, /- 5 findings checked word for word against their document; 1 removed \(quote not found\)\./)
  assert.match(checks, /- 2 law searches\./)
  assert.match(checks, /- 4 statements of the comparison checked; 1 removed\./)
  assert.match(checks, /- Removed by the check \(not supported by the quotes\): Unsupported claim — no quote/)
  assert.match(checks, /- Not read: c\.txt — unreadable/)
  assert.deepStrictEqual(r.csv, [['Document', 'Kind', 'Level', 'Finding', 'What it means', 'Where', 'Quote', 'Law'], ['a.txt', 'risk', 'high', 'Unlimited liability', 'No cap.', '§ 4', 'liable for all damage', 'ABGB § 1313']])
})

test('investigate reportOf: a legacy finding without location still renders table and csv', () => {
  const fixture = invFixture()
  fixture.documents[0].findings.push({ level: 'medium', kind: 'deadline', title: 'Legacy finding', detail: 'Stored before location existed.', quote: 'notice period', sources: [] })
  const r = inv.reportOf(fixture)
  assert.ok(r.sections[2].table.some((row) => row[0] === 'MEDIUM · Legacy finding'), 'table keeps the finding')
  assert.ok(r.csv.some((row) => row[3] === 'Legacy finding'), 'csv keeps the finding')
})

test('investigate reportOf (DE): German headings', () => {
  const fixture = invFixture(); fixture.language = 'de'
  const r = inv.reportOf(fixture)
  assert.strictEqual(r.title, 'Untersuchung: Who is liable?')
  assert.deepStrictEqual(r.sections.map((s) => s.title), ['Antwort', 'Über alle Dokumente', 'Dokument: a.txt', 'Dokument: b.txt', 'Wie geprüft wurde'])
})

test('investigate guards and handle: bad ids, presets route, unknown route', () => {
  assert.throws(() => inv.get('inv_bad'), /unknown investigation/)
  assert.throws(() => inv.get(null), /unknown investigation/)
  assert.throws(() => inv.docResult('inv_0123456789abcdef'), /unknown document result/)
  const presets = inv.handle('GET', '/api/investigate/presets', null)
  assert.strictEqual(presets.status, 200)
  assert.deepStrictEqual(presets.json.presets.map((p) => p.id).sort(), ['advantages', 'exit', 'liability', 'obligations'])
  assert.strictEqual(inv.handle('GET', '/api/nope', null), null)
  const bad = inv.handle('GET', '/api/investigation', new URLSearchParams(''))
  assert.deepStrictEqual(bad, { status: 400, json: { error: 'unknown investigation' } })
})

// ── diligence: optionsFor / constants ────────────────────────────────────
test('diligence optionsFor: perspective and deal type from EN/DE words', () => {
  assert.deepStrictEqual(dd.optionsFor(''), { perspective: 'buyer', dealType: 'share_purchase' })
  assert.deepStrictEqual(dd.optionsFor('verkäufer apa'), { perspective: 'seller', dealType: 'asset_purchase' })
  assert.deepStrictEqual(dd.optionsFor('target jv'), { perspective: 'target', dealType: 'joint_venture' })
  assert.deepStrictEqual(dd.optionsFor('käufer anteilskauf'), { perspective: 'buyer', dealType: 'share_purchase' })
  assert.deepStrictEqual(dd.optionsFor('merger'), { perspective: 'buyer', dealType: 'merger' })
  assert.deepStrictEqual(dd.optionsFor('SPA timing'), { perspective: 'buyer', dealType: 'share_purchase', focus: 'timing' })
})

test('diligence optionsFor: leftover words become the focus, capped at 200', () => {
  assert.deepStrictEqual(dd.optionsFor('buyer share review the tax indemnities'), { perspective: 'buyer', dealType: 'share_purchase', focus: 'review the tax indemnities' })
  const long = dd.optionsFor(`share ${'y'.repeat(250)}`)
  assert.strictEqual(long.focus.length, 200)
  assert.strictEqual('focus' in dd.optionsFor('buyer share'), false)
})

test('diligence COLUMNS/TIERS/CATEGORIES/EXPECTED: exact sets and invariants', () => {
  assert.deepStrictEqual(dd.COLUMNS.map((c) => c.id), ['doc_type', 'parties', 'governing_law', 'term', 'change_of_control', 'assignment', 'termination', 'liability', 'exclusivity', 'ip', 'data_protection', 'guarantees', 'disputes'])
  assert.strictEqual(new Set(dd.COLUMNS.map((c) => c.id)).size, dd.COLUMNS.length)
  for (const c of dd.COLUMNS) assert.ok(c.label && c.prompt, `${c.id} labelled and prompted`)
  const docType = dd.COLUMNS.find((c) => c.id === 'doc_type')
  assert.strictEqual(docType.options.length, 15)
  assert.ok(docType.options.includes('share purchase agreement'))
  assert.deepStrictEqual(dd.COLUMNS.filter((c) => c.type === 'yesno').map((c) => c.id), ['change_of_control', 'assignment', 'exclusivity', 'data_protection'])
  assert.deepStrictEqual(dd.TIERS, ['deal_breaker', 'price_affecting', 'standard', 'informational'])
  assert.deepStrictEqual(dd.CATEGORIES, ['financial', 'legal', 'regulatory', 'operational', 'environmental', 'tax', 'employment', 'ip', 'litigation', 'compliance', 'data_protection'])
  assert.deepStrictEqual(Object.keys(dd.EXPECTED).sort(), ['asset_purchase', 'joint_venture', 'merger', 'share_purchase'])
  for (const [deal, kinds] of Object.entries(dd.EXPECTED)) {
    for (const k of kinds) assert.ok(docType.options.includes(k), `${deal} expects known doc type ${k}`)
  }
  assert.ok(dd.EXPECTED.share_purchase.includes('financial statement'))
})

// ── diligence: brief / reportOf ──────────────────────────────────────────
function ddFixture() {
  return {
    perspective: 'buyer', dealType: 'share_purchase', createdAt: '2026-12-02T09:00:00.000Z', gridId: null,
    overview: { summary: 'Two contracts matter.', readiness: 'conditional', priorities: ['Get the waiver', 'Check the cap'] },
    documents: [{
      name: 'lease.txt',
      flags: [
        { tier: 'deal_breaker', category: 'legal', title: 'Change of control', why: 'Consent needed', action: 'Get waiver', location: '§ 9', quote: 'may terminate on change' },
        { tier: 'standard', category: 'tax', title: 'Tax gross-up', why: 'Cost', action: 'Ask', location: '§ 5', quote: 'gross up' },
      ],
    }],
    missing: ['tax'],
    byTier: { deal_breaker: 1, price_affecting: 0, standard: 1, informational: 0 },
    stats: { documents: 1, flags: 2, dropped: 2 },
    skipped: [{ name: 'old.pdf', note: '' }],
  }
}

test('diligence brief: counts, deal breakers capped per document, missing line', () => {
  const fixture = ddFixture()
  fixture.documents[0].flags = ['DB1', 'DB2', 'DB3', 'DB4'].map((title) => ({ tier: 'deal_breaker', title }))
  fixture.stats = { documents: 1, flags: 4, dropped: 0 }
  fixture.byTier = { deal_breaker: 4, price_affecting: 0, standard: 0, informational: 0 }
  const lines = dd.brief(fixture).split('\n')
  assert.strictEqual(lines[0], 'Due diligence: 1 documents, 4 red flags (4 deal breakers, 0 price-affecting).')
  assert.strictEqual(lines[1], 'Two contracts matter.')
  assert.deepStrictEqual(lines.slice(2, 5), ['- lease.txt: DB1', '- lease.txt: DB2', '- lease.txt: DB3'])
  assert.strictEqual(lines[5], 'Not in the data room: tax')
  const bare = ddFixture(); bare.overview.summary = ''; bare.missing = []
  assert.strictEqual(dd.brief(bare).split('\n').length, 2) // header + the one deal breaker
})

test('diligence reportOf: summary counts, readiness, red-flag table, missing, csv', () => {
  const r = dd.reportOf(ddFixture())
  assert.strictEqual(r.title, 'Due diligence')
  assert.strictEqual(r.subtitle, '2026-12-02 · 1 documents · for the buyer')
  assert.deepStrictEqual(r.sections.map((s) => s.title), ['Summary', 'Red flags', 'Not in the data room', 'How this was checked'])
  const summary = r.sections[0].text
  assert.strictEqual(summary[0], 'We act for the buyer in a share purchase. 1 documents reviewed, 2 red flags: 1 deal breaker, 0 price-affecting, 1 standard, 0 for information.')
  assert.ok(summary.includes('Two contracts matter.'))
  assert.ok(summary.includes('**Readiness:** ready with conditions'))
  assert.ok(summary.includes('- 1. Get the waiver\n- 2. Check the cap'))
  assert.deepStrictEqual(r.sections[1].table, [
    ['Tier', 'Document', 'Flag', 'Why', 'What to do', 'Where', 'Quote'],
    ['Deal breaker', 'lease.txt', 'Change of control', 'Consent needed', 'Get waiver', '§ 9', '"may terminate on change"'],
    ['Standard', 'lease.txt', 'Tax gross-up', 'Cost', 'Ask', '§ 5', '"gross up"'],
  ])
  assert.match(r.sections[2].text[0], /A data room for a share purchase usually also has: tax\./)
  assert.match(r.sections[3].text, /2 flags were removed because their quote was not found/)
  assert.match(r.sections[3].text, /- Not read: old\.pdf/)
  assert.deepStrictEqual(r.csv[0], ['Tier', 'Category', 'Document', 'Flag', 'Why', 'What to do', 'Where', 'Quote'])
  assert.deepStrictEqual(r.csv[1], ['Deal breaker', 'legal', 'lease.txt', 'Change of control', 'Consent needed', 'Get waiver', '§ 9', 'may terminate on change'])
  assert.deepStrictEqual(r.sheets, [])
})

test('diligence reportOf: no flags and nothing missing', () => {
  const fixture = ddFixture()
  fixture.documents = [{ name: 'clean.txt', flags: [] }]
  fixture.missing = []
  fixture.byTier = { deal_breaker: 0, price_affecting: 0, standard: 0, informational: 0 }
  fixture.stats = { documents: 1, flags: 0, dropped: 0 }
  const r = dd.reportOf(fixture)
  assert.deepStrictEqual(r.sections.map((s) => s.title), ['Summary', 'Red flags', 'How this was checked'])
  assert.strictEqual(r.sections[1].text, 'No red flags found.')
  assert.strictEqual(r.csv.length, 1)
})

test('diligence guards and handle: bad ids and unknown route', () => {
  assert.throws(() => dd.get('dd_bad'), /unknown due-diligence review/)
  assert.throws(() => dd.get(null), /unknown due-diligence review/)
  assert.throws(() => dd.docResult('dd_0123456789abcdef'), /unknown document result/)
  assert.deepStrictEqual(dd.handle('GET', '/api/diligence', new URLSearchParams('')), { status: 400, json: { error: 'unknown due-diligence review' } })
  assert.strictEqual(dd.handle('GET', '/api/nope', null), null)
})
