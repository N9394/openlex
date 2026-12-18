"use strict"
/**
 * Folder-hit result.id must not carry the absolute folder path (item126b;
 * Polar probe 015bd9493f1a measured the sink at 68327c3, still present at
 * ced50d3). The folder adapter built `id` from the raw hit path
 * (`${h.path}#${chunk}`), so every folder result's id embedded the full
 * filesystem path — matter-identifying folder names included. The id is not
 * model-visible (the tools render never prints it and `sourceResults` drops
 * it), but raw results[] are returned to local callers today
 * (`POST /api/sources/search`, `openlex sources search --json`) and any
 * future verbatim consumer (session records, debug dumps) would inherit the
 * full path. The id is now
 * source-scoped basename + chunk (`${name}-${basename}#${chunk}`), matching
 * the basename discipline `title`/`citation` already had; those fields and
 * the tools render / sourceResults shapes are unchanged.
 *
 * Library is stubbed (canary folder registered, canned hits, addFolder must
 * not be called) — the same harness shape as the item126 probe.
 *
 *   node --test test/sources_folder_id.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-src-folder-id-'))
process.env.LEXVAULT_DATA_DIR = DATA

const DIR = '/CANARY126MatterDir'
let hits = []

let sources, policy
const setSources = (s) => fs.writeFileSync(path.join(DATA, 'openlex.json'), JSON.stringify({ sources: s }))
const folderSource = () => ({ 'canary-folder': { type: 'folder', kind: 'firm', path: DIR } })
const auditDelta = (before) => {
  const text = fs.existsSync(policy.AUDIT_PATH) ? fs.readFileSync(policy.AUDIT_PATH, 'utf8') : ''
  return text.slice(before)
}
const auditLen = () => (fs.existsSync(policy.AUDIT_PATH) ? fs.readFileSync(policy.AUDIT_PATH, 'utf8').length : 0)

test.before(async () => {
  fs.mkdirSync(path.join(DATA, 'workspace'), { recursive: true })
  require('../src/workspace').setBase(path.join(DATA, 'workspace'))
  // Stub './library' in require.cache before the folder adapter loads it
  // (the adapter requires it at call time).
  const libPath = require.resolve('../src/library.js')
  require.cache[libPath] = {
    id: libPath, filename: libPath, loaded: true,
    exports: {
      status: () => ({ folders: [{ path: DIR }] }),
      search: async () => hits,
      addFolder: async () => { throw new Error('addFolder must not be called') },
    },
  }
  sources = require('../src/sources')
  policy = require('../src/policy')
  policy.setRule(null, { mode: 'local-only' })
})
test.after(() => { fs.rmSync(DATA, { recursive: true, force: true }) })

test('canary arm: folder hit id is source-scoped basename, abs DIR absent; title/citation unchanged', async () => {
  hits = [{ path: `${DIR}/CANARY126-secret-matter.pdf`, text: 'Clause 7 applies.', chunk: 3 }]
  setSources(folderSource())
  const before = auditLen()
  const r = await policy.withMatter(null, () => sources.search({ query: 'canary126 query', sources: ['canary-folder'], limit: 5 }))
  assert.deepStrictEqual(r.searched, ['canary-folder'])
  assert.deepStrictEqual(r.skipped, [])
  assert.strictEqual(r.results.length, 1)
  const x = r.results[0]
  assert.strictEqual(x.id, 'canary-folder-CANARY126-secret-matter.pdf#3')
  assert.ok(!x.id.includes(DIR), `abs folder path in id: ${x.id}`)
  // title (basename fallback) and citation behavior unchanged
  assert.strictEqual(x.title, 'CANARY126-secret-matter.pdf')
  assert.strictEqual(x.citation, 'CANARY126-secret-matter.pdf')
  assert.ok(!auditDelta(before).includes(DIR), 'abs folder path in audit line')
})

test('control arm: titled hit in a subfolder — id basename-only, title/citation unchanged', async () => {
  hits = [{ path: `${DIR}/precedents/nda-template.txt`, title: 'NDA template', text: 'Clause 7 applies.', chunk: 0 }]
  setSources(folderSource())
  const r = await policy.withMatter(null, () => sources.search({ query: 'nda', sources: ['canary-folder'], limit: 5 }))
  assert.strictEqual(r.results.length, 1)
  const x = r.results[0]
  assert.strictEqual(x.id, 'canary-folder-nda-template.txt#0')
  assert.ok(!x.id.includes(DIR) && !x.id.includes('precedents'), `folder path in id: ${x.id}`)
  assert.strictEqual(x.title, 'NDA template')
  assert.strictEqual(x.citation, 'nda-template.txt')
})

test('different chunks of one file keep distinct ids; chunk 0 kept at rank >0; missing chunk falls back to rank', async () => {
  hits = [
    { path: `${DIR}/doc.pdf`, text: 'one', chunk: 3 },
    { path: `${DIR}/doc.pdf`, text: 'two', chunk: 0 },
    { path: `${DIR}/other.pdf`, text: 'three' },
  ]
  setSources(folderSource())
  const r = await policy.withMatter(null, () => sources.search({ query: 'doc', sources: ['canary-folder'], limit: 5 }))
  assert.deepStrictEqual(r.results.map((x) => x.id), [
    'canary-folder-doc.pdf#3',
    'canary-folder-doc.pdf#0',
    'canary-folder-other.pdf#2',
  ])
})

test('tools render + sourceResults shapes unchanged: no id field, title/citation as before', async () => {
  hits = [{ path: `${DIR}/CANARY126-secret-matter.pdf`, text: 'Clause 7 applies.', chunk: 3 }]
  setSources(folderSource())
  const { dispatch } = require('../src/tools')
  const r = await policy.withMatter(null, () => dispatch({}, 'search_sources', { query: 'canary126 query', sources: ['canary-folder'] }))
  assert.match(r.output, /\[1\] \(canary-folder · firm\) CANARY126-secret-matter\.pdf — CANARY126-secret-matter\.pdf/)
  assert.match(r.output, /Clause 7 applies\./)
  assert.deepStrictEqual(r.sourceResults, [{
    source: 'canary-folder',
    title: 'CANARY126-secret-matter.pdf',
    citation: 'CANARY126-secret-matter.pdf',
    url: null,
  }])
  assert.ok(!Object.prototype.hasOwnProperty.call(r.sourceResults[0], 'id'), 'sourceResults must not carry id')
})
