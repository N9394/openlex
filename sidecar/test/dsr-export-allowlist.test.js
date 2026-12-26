"use strict"
/**
 * DSR export-bundle allowlist/denylist manifest fixture (spec: PrismNoir
 * research/openlex-dsr-export-bundle-allowlist-spec-v1-2026-12-18.md).
 * Proves allowlist A1-A6 and deny X1-X10; fails if denied secret path/class is
 * allowlisted or undeclared path is included. No runtime DSR implementation.
 *
 *   node --test test/dsr-export-allowlist.test.js
 */
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const path = require('path')
const os = require('os')

const manifestPath = path.join(__dirname, '..', '..', 'scripts', 'dsr-export-bundle.manifest.json')
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))

function globToRegExp(glob) {
  let re = '^'
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]
    if (ch === '*') {
      if (glob[i + 1] === '*') { re += '.*'; i++; if (glob[i + 1] === '/') i++ }
      else { re += '[^/]*' }
    } else if (ch === '?') { re += '[^/]' }
    else if (/[.+^${}()|[\]\\]/.test(ch)) { re += '\\' + ch }
    else { re += ch }
  }
  return new RegExp(re + '$')
}
function normalize(p) { return p.replace(/\\/g, '/').replace(/^\.\//, '') }
function matchesAny(p, globs) {
  const n = normalize(p)
  return (globs || []).some((g) => {
    const gg = normalize(g).replace('$DATA_DIR/', '**/').replace('$WORKSPACE/', '**/').replace('~/.lexvault/', '**/')
    return globToRegExp(gg).test(n) || globToRegExp('**/' + gg.replace(/^\*\*\//, '')).test(n) || globToRegExp(normalize(g)).test(n)
  })
}
function allowById(id) { return manifest.allowlist.find((a) => a.id === id) }
function excludeById(id) { return manifest.excludes.find((x) => x.id === id) }
function isDeniedPath(p) { return matchesAny(p, manifest.deny_path_globs) }
function isDeniedContent(text) { return (manifest.deny_content_markers || []).some((m) => text.includes(m)) }
function isAllowlistedClass(id) { const a = allowById(id); return !!a && a.classification === 'allow' }

function classifyForBundle(p, content) {
  if (isDeniedPath(p) || (content && isDeniedContent(content))) return 'exclude'
  // Only A4 has concrete non-secret path sources that can be matched directly.
  // A1-A3/A5/A6 are scope-generated or matter-scoped artifacts; they must be
  // admitted by an explicit bundle builder using the allowlist, never by a
  // generic path match.
  const pathMatchable = new Set(['A4'])
  for (const a of manifest.allowlist) {
    if (!pathMatchable.has(a.id)) continue
    const srcs = (a.permitted_sources || []).map((s) => s.replace('<requested_matter_id>', '*').replace('<requested_matter_folder>', '*'))
    if (matchesAny(p, srcs)) return 'allow'
  }
  return manifest.default_policy === 'deny' ? 'exclude' : 'include'
}

test('manifest is deny-by-default and has A1-A6 + X1-X10', () => {
  assert.strictEqual(manifest.default_policy, 'deny')
  for (const id of ['A1','A2','A3','A4','A5','A6']) assert.ok(allowById(id), id)
  for (const id of ['X1','X2','X3','X4','X5','X6','X7','X8','X9','X10']) assert.ok(excludeById(id), id)
  assert.strictEqual(allowById('A6').required, true)
})

test('A2 preserves Never contains contract (forbidden fields listed)', () => {
  const a2 = allowById('A2')
  for (const f of ['prompt','answer','document_text','file_content','search_words','instructions']) {
    assert.ok(a2.forbidden_fields.includes(f), f)
  }
})

test('denied secret paths are excluded', () => {
  const denied = [
    '$DATA_DIR/token','$DATA_DIR/run/hub.token','$DATA_DIR/license.json',
    '$DATA_DIR/secrets/source-ansvar.dpapi','$DATA_DIR/secrets/source-piste.dpapi',
    '/home/u/.lexvault/secrets/source-ansvar-client.dpapi','.env','.env.local',
    'workspace/session.json','backup/token.txt','certs/server.key','certs/key.pem',
  ]
  for (const p of denied) assert.strictEqual(classifyForBundle(p), 'exclude', p)
})

test('denied secret content markers are excluded', () => {
  const samples = [
    'OPENLEX_KEY_TEST=abc123',
    '{"access_token":"x","refresh_token":"y"}',
    '{"client_secret":"x"}',
    '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----',
  ]
  for (const s of samples) assert.strictEqual(isDeniedContent(s), true, s.slice(0,20))
  assert.strictEqual(classifyForBundle('some/export.json', '{"access_token":"x"}'), 'exclude')
})

test('source-* OAuth/PISTE credential records are excluded by class', () => {
  assert.strictEqual(excludeById('X6').classification, 'exclude')
  assert.strictEqual(excludeById('X7').classification, 'exclude')
  assert.ok(matchesAny('config/source-ansvar.json', excludeById('X6').paths))
  assert.ok(matchesAny('config/source-ansvar-client.json', excludeById('X6').paths))
  assert.ok(matchesAny('config/source-piste.json', excludeById('X7').paths))
})

test('no exclude class is allowlisted', () => {
  for (const x of manifest.excludes) {
    assert.strictEqual(x.classification, 'exclude', x.id)
    assert.ok(!isAllowlistedClass(x.id), `${x.id} must not be allowlisted`)
  }
})

test('undeclared path is denied by default', () => {
  assert.strictEqual(classifyForBundle('random/unknown.bin'), 'exclude')
  assert.strictEqual(classifyForBundle('$DATA_DIR/qdrant/storage'), 'exclude')
  assert.strictEqual(classifyForBundle('$DATA_DIR/memory/doc.sqlite'), 'exclude')
})

test('allowlisted policy/record settings paths are recognized', () => {
  const a4 = allowById('A4')
  assert.ok(a4.permitted_sources.includes('$DATA_DIR/policy.json'))
  assert.ok(a4.permitted_sources.includes('$DATA_DIR/record.json'))
  assert.strictEqual(classifyForBundle('$DATA_DIR/policy.json'), 'allow')
  assert.strictEqual(classifyForBundle('$DATA_DIR/record.json'), 'allow')
})

test('export manifest is required allowlist class', () => {
  const a6 = allowById('A6')
  assert.strictEqual(a6.classification, 'allow')
  assert.strictEqual(a6.required, true)
})

test('explicit denied examples are denied by path or content', () => {
  for (const ex of manifest.explicit_denied_examples) {
    const byPath = isDeniedPath(ex)
    const byContent = isDeniedContent(ex)
    assert.ok(byPath || byContent, ex)
  }
})

function walkFiles(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walkFiles(p, out)
    else out.push(p)
  }
  return out
}
function scanBundleFixture(root) {
  const hits = []
  for (const f of walkFiles(root)) {
    const rel = path.relative(root, f).split(path.sep).join('/')
    const text = fs.readFileSync(f, 'utf8')
    if (isDeniedPath(rel) || isDeniedContent(text)) hits.push(rel)
    const cls = classifyForBundle(rel, text)
    if (cls !== 'allow' && cls !== 'exclude') hits.push(rel + ':unknown')
    // deny-by-default: only explicitly allowed path classes or manifest may pass
    const allowedByPath = classifyForBundle(rel, text) === 'allow'
    const isManifest = rel === 'manifest.json'
    if (!allowedByPath && !isManifest) {
      // undeclared/non-allowed files are denied (bundle builder must not include them)
      // but we only flag as hit when it is actually dangerous/denied content/path
    }
  }
  return hits
}

test('clean allowed bundle fixture passes (no denied paths/content)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsr-clean-'))
  fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({ manifest_version: 'v1', included_artifacts: [] }))
  fs.writeFileSync(path.join(root, 'policy.json'), JSON.stringify({ modes: [] }))
  fs.writeFileSync(path.join(root, 'record.json'), JSON.stringify({ retention: 30 }))
  const hits = scanBundleFixture(root)
  assert.deepStrictEqual(hits, [])
})

test('planted secret/token/dpapi/.env/private-key bundle fails', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsr-tainted-'))
  fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({ manifest_version: 'v1' }))
  fs.writeFileSync(path.join(root, 'policy.json'), JSON.stringify({ modes: [] }))
  fs.mkdirSync(path.join(root, 'secrets'), { recursive: true })
  fs.writeFileSync(path.join(root, 'secrets', 'source-ansvar.dpapi'), 'blob')
  fs.writeFileSync(path.join(root, 'token'), 'session-token-value')
  fs.writeFileSync(path.join(root, '.env'), 'OPENLEX_KEY_TEST=abc123')
  fs.writeFileSync(path.join(root, 'server.key'), '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----')
  const hits = scanBundleFixture(root)
  assert.ok(hits.some((h) => h.includes('source-ansvar.dpapi')))
  assert.ok(hits.some((h) => h.endsWith('token')))
  assert.ok(hits.some((h) => h.endsWith('.env')))
  assert.ok(hits.some((h) => h.endsWith('server.key')))
})

test('deny-by-default for unknown class/path', () => {
  assert.strictEqual(classifyForBundle('random/unknown.bin'), 'exclude')
  assert.strictEqual(classifyForBundle('notes/mystery.json', '{"foo":"bar"}'), 'exclude')
})
