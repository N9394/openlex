"use strict"
/**
 * Every findMany in the legacy server routes must be bounded (item 284,
 * census item 282: 36/46 findMany unbounded, 8 of them route-facing).
 * A route-facing call is bounded when its argument block carries `take:`
 * or `distinct:`. Two vault-stats queries are dispositioned exceptions:
 * the studied-card statistic needs the complete id set (payload is ids
 * only, and the follow-up query is id-bounded by that list); they are
 * allowlisted by model+file and must keep that shape. The account export
 * is cursor-batched (complete export, bounded per-query) so its findMany
 * carries `take:` inside the batching helper.
 *
 * Static scan like loopback.test.js: the legacy server ships as compiled
 * dist with no runnable harness in this repo (its deps are not installed
 * here), so the bound is pinned at the source.
 *
 *   node --test test/legacy_findmany_bounds.test.js
 */
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const path = require('path')

const ROUTES = path.resolve(__dirname, '..', '..', 'desktop', 'server', 'dist', 'routes')
// Dispositioned exceptions (item 284): complete-id-set statistic queries.
const ALLOWLIST = new Set(['vault.js:studyProgress', 'vault.js:studyCard'])

/** Argument block of the call whose '(' is at openIdx, strings stripped. */
function callBlock(src, openIdx) {
  let depth = 0
  for (let i = openIdx; i < src.length; i++) {
    const c = src[i]
    if (c === "'" || c === '"' || c === '`') {
      const quote = c
      i++
      while (i < src.length && src[i] !== quote) { if (src[i] === '\\') i++; i++ }
      continue
    }
    if (c === '(') depth++
    else if (c === ')') { depth--; if (depth === 0) return src.slice(openIdx, i + 1) }
  }
  return src.slice(openIdx)
}

function findManyCalls(file) {
  const src = fs.readFileSync(file, 'utf8')
  const calls = []
  const re = /(\w+)\.findMany\(/g
  let m
  while ((m = re.exec(src))) {
    const block = callBlock(src, re.lastIndex - 1)
    calls.push({
      model: m[1],
      line: src.slice(0, m.index).split('\n').length,
      bounded: /\btake\s*:/.test(block) || /\bdistinct\s*:/.test(block),
      block,
    })
  }
  return calls
}

test('legacy route findMany calls are bounded (take/distinct) or dispositioned', () => {
  const files = fs.readdirSync(ROUTES).filter((f) => f.endsWith('.js'))
  assert.ok(files.length > 0, 'route files not found')
  const offenders = []
  let total = 0
  for (const f of files) {
    for (const call of findManyCalls(path.join(ROUTES, f))) {
      total++
      if (call.bounded) continue
      if (ALLOWLIST.has(`${f}:${call.model}`)) continue
      offenders.push(`${f}:${call.line} ${call.model}.findMany unbounded`)
    }
  }
  // 8 census sites; the export's two queries consolidate into one batched
  // helper call site, so 7 findMany calls remain across routes/.
  assert.ok(total >= 7, `expected at least the census sites, found ${total}`)
  assert.deepStrictEqual(offenders, [])
})

test('account export fetches in cursor batches (complete export, bounded queries)', () => {
  const src = fs.readFileSync(path.join(ROUTES, 'account.js'), 'utf8')
  assert.match(src, /EXPORT_BATCH_SIZE\s*=\s*500/, 'batch size constant')
  assert.match(src, /take:\s*EXPORT_BATCH_SIZE/, 'helper must take one batch at a time')
  assert.match(src, /cursor:\s*{\s*id:\s*cursor\s*}/, 'helper must cursor by id')
  assert.match(src, /skip:\s*1/, 'helper must skip the cursor row')
  assert.match(src, /batch\.length\s*<\s*EXPORT_BATCH_SIZE/, 'helper must stop on a short batch')
  assert.match(src, /fetchAllExportRows\(prisma\.document/, 'documents export must use the helper')
  assert.match(src, /fetchAllExportRows\(prisma\.vaultItem/, 'vault export must use the helper')
})

test('dispositioned stats queries keep the id-set shape the statistic needs', () => {
  const src = fs.readFileSync(path.join(ROUTES, 'vault.js'), 'utf8')
  const progress = findManyCalls(path.join(ROUTES, 'vault.js')).find((c) => c.model === 'studyProgress')
  assert.ok(progress, 'studyProgress query missing')
  assert.match(progress.block, /select:\s*{\s*cardId:\s*true\s*}/, 'studyProgress must select cardId only')
  const cards = findManyCalls(path.join(ROUTES, 'vault.js')).find((c) => c.model === 'studyCard')
  assert.ok(cards, 'studyCard query missing')
  assert.match(cards.block, /id:\s*{\s*in:\s*studiedCardIds\s*}/, 'studyCard must stay id-bounded by the progress list')
  assert.ok(src.includes('/stats/summary'), 'stats route missing')
})
