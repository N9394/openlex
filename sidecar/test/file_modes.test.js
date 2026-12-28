"use strict"
/**
 * At-rest file modes for sensitive stores (backlog item 33; Polar census
 * d7d5dc44e2c7: 163 of 179 writers relied on the process umask, landing
 * 0644 files / 0755 dirs under a default umask 022).
 *
 *   node --test test/file_modes.test.js
 *
 * Spawned child (test/fixtures/file_modes_driver.js) drives the real
 * writers against a scratch DATA_DIR under umask 022 with a loopback fake
 * model; this parent stats the whole tree and asserts every driven Table A
 * file is <=0600 and every store dir (and the data dir itself) <=0700.
 * Exception: browser-profile/ — reaching its mkdir needs a real Chromium
 * launch, which destabilised the parallel suite (see the driver fixture);
 * its 0700 mkdir is the same one-line pattern, verified by inspection.
 * POSIX only — on Windows the modes are meaningless (user-profile ACLs
 * apply), so the tests skip there rather than pass vacuously.
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync } = require('child_process')

const SRC = path.join(__dirname, '..', 'src')
const DRIVER = path.join(__dirname, '..', 'test-support', 'file_modes_driver.js')
const skipPosix = process.platform === 'win32' ? 'POSIX file modes only (Windows: user-profile ACLs)' : false
// The sqlite arm needs the optional native dep; without it the driver writes no
// sqlite file and the arm fails on "no file exercised", not on a mode violation.
const noSqlite = (() => { try { require.resolve('better-sqlite3'); return false } catch { return 'better-sqlite3 not installed' } })()

const STORE_DIRS = ['attachments', 'sessions', 'memory', 'drafts', 'batches', 'investigations', 'diligence', 'analyses', 'lists', 'plans', 'chain', 'grids']
// file-name patterns per sensitive class; every class must be exercised (>=1 file)
const FILE_CLASSES = [
  ['providers.json', /^providers\.json$/],
  ['openlex.json (harness user layer)', /^openlex\.json$/],
  ['sidecar-turndump.jsonl', /^sidecar-turndump\.jsonl$/],
  ['attachments/*.txt', /^attachments\/[^/]+\.txt$/],
  ['attachments/*.json', /^attachments\/[^/]+\.json$/],
  ['sessions/*.jsonl', /^sessions\/[^/]+\.jsonl$/],
  ['drafts/*.json', /^drafts\/[^/]+\.json$/],
  ['batches/*.json', /^batches\/[^/]+\.json$/],
  ['investigations/*.json', /^investigations\/[^/]+\.json$/],
  ['diligence/*.json', /^diligence\/[^/]+\.json$/],
  ['analyses/*.json', /^analyses\/[^/]+\.json$/],
  ['lists/*.json', /^lists\/[^/]+\.json$/],
  ['plans/*.json', /^plans\/[^/]+\.json$/],
  ['monitors.json', /^monitors\.json$/],
  ['monitor-alerts.jsonl', /^monitor-alerts\.jsonl$/],
  ['chain/*.jsonl', /^chain\/[^/]+\.jsonl$/],
  ['grids/*.json', /^grids\/[^/]+\.json$/],
]

function statTree(dir, base, out) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    out.push({ rel: path.relative(base, p), dir: e.isDirectory(), mode: fs.statSync(p).mode & 0o777 })
    if (e.isDirectory()) statTree(p, base, out)
  }
  return out
}

function drive(label, { env = {}, argv = [], memoryFile, ftsFile }) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), `openlex-modes-${label}-`))
  const DATA = path.join(work, 'data') // not pre-created: the engine must create it owner-only
  try {
    const out = execFileSync(process.execPath, [DRIVER, DATA, SRC, ...argv], {
      encoding: 'utf8', timeout: 180000, maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, LEXVAULT_DATA_DIR: DATA, OPENLEX_DATA_DIR: DATA, ...env },
    })
    const line = out.split('\n').find((l) => l.startsWith('{"umask"'))
    assert.ok(line, `${label}: driver printed no result (stdout tail: ${out.split('\n').slice(-3).join(' | ')})`)
    const result = JSON.parse(line)
    const failed = result.steps.filter((s) => !s.ok && s.required)
    assert.deepStrictEqual(failed.map((s) => `${s.step}: ${s.error}`), [], `${label}: driver steps failed`)
    assert.strictEqual(result.umask, '22', `${label}: driver must run under umask 022 (got ${result.umask})`)

    const tree = statTree(DATA, DATA, [])
    const violations = []
    const check = (rel, mode, limit, kind) => { const m = mode & 0o777; if (m & ~limit) violations.push(`${kind} ${rel} mode ${m.toString(8).padStart(3, '0')} exceeds ${(limit & 0o777).toString(8)}`) }

    // the data dir itself and the store dirs: <=0700
    check('.', fs.statSync(DATA).mode, 0o700, 'dir')
    for (const d of [...STORE_DIRS, 'law-data/probe']) {
      const hit = tree.find((t) => t.dir && t.rel === d)
      assert.ok(hit, `${label}: store dir ${d} was not created`)
      check(d, hit.mode, 0o700, 'dir')
    }
    // browser-profile is not asserted: driving its mkdir needs a real
    // Chromium launch (see the driver fixture). If a profile dir is ever
    // present in the tree it must still be <=0700.
    const profile = tree.find((t) => t.dir && t.rel === 'browser-profile')
    if (profile) check('browser-profile', profile.mode, 0o700, 'dir')

    // sensitive files: <=0600, every class exercised
    const files = [
      ...FILE_CLASSES,
      [memoryFile, new RegExp(`^memory/[^/]+\\.${memoryFile}$`)],
      [ftsFile, new RegExp(`^law-data/probe/index\\.${ftsFile}$`)],
    ]
    for (const [name, re] of files) {
      const hits = tree.filter((t) => !t.dir && re.test(t.rel))
      assert.ok(hits.length >= 1, `${label}: no file exercised for ${name}`)
      for (const h of hits) check(h.rel, h.mode, 0o600, 'file')
    }
    assert.deepStrictEqual(violations, [], `${label}: sensitive files/dirs above their mode ceiling`)
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
}

test('Table A stores are owner-only under umask 022 (sqlite memory + sqlite fts)', { skip: skipPosix || noSqlite }, () => {
  drive('sqlite', { env: { OPENLEX_FTS: '' }, memoryFile: 'sqlite', ftsFile: 'sqlite' })
})

test('Table A stores are owner-only under umask 022 (JSON memory fallback + scan fts)', { skip: skipPosix }, () => {
  drive('fallback', { env: { OPENLEX_FTS: 'scan' }, argv: ['block-sqlite'], memoryFile: 'json', ftsFile: 'jsonl' })
})
