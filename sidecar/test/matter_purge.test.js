"use strict"
/**
 * Deleting a matter must delete what is stored under it, not just its entry:
 * a canary seeded in every store that accepts matter-scoped data is gone
 * afterwards from all of them except the metadata-only audit log, and the
 * dry-run manifest names exactly what the purge then removes.
 *
 *   node --test test/matter_purge.test.js
 *
 * Offline: a throwaway data dir and workspace, no model.
 */

const test = require('node:test')
const assert = require('assert')
const crypto = require('crypto')
const fs = require('fs')
const os = require('os')
const path = require('path')

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-purge-'))
const DATA = path.join(TMP, 'data')
const WORKSPACE = path.join(TMP, 'workspace')
process.env.LEXVAULT_DATA_DIR = DATA
process.env.OPENLEX_WORKSPACE = WORKSPACE

const CANARY = `CANARY-${crypto.randomBytes(6).toString('hex')}`
const { purge, describe: purgeManifest } = require('../src/matter_purge')
const matters = require('../src/matters')
const policy = require('../src/policy')
const workspace = require('../src/workspace')
const saved = require('../src/saved')
const session = require('../src/session')
const attachments = require('../src/attachments')
const activity = require('../src/activity')

test.after(() => fs.rmSync(TMP, { recursive: true, force: true }))

/** Every file under a root with canary and matter-id counts. */
function scan(roots, matterId) {
  const rows = new Map()
  const walk = (dir, label) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) { walk(p, label); continue }
      const rel = path.relative(roots[label], p)
      const store = `${label}:${rel.includes(path.sep) ? rel.split(path.sep)[0] : rel}`
      const buf = fs.readFileSync(p)
      const row = rows.get(store) || { store, files: 0, canary: 0, matterId: 0 }
      row.files++
      row.canary += buf.toString('utf8').split(CANARY).length - 1
      row.matterId += buf.toString('utf8').split(matterId).length - 1
      rows.set(store, row)
    }
  }
  walk(roots.data, 'data')
  walk(roots.workspace, 'workspace')
  return [...rows.values()]
}

test('a purge removes every store, the dry run names them, the audit log stays metadata-only', async () => {
  const matter = matters.create({ title: `Purge probe ${CANARY}`, client: 'Probe', privileged: true })
  const id = matter.id
  saved.add({ matterId: id, kind: 'note', title: `Note ${CANARY}`, content: `Saved ${CANARY}` })
  new session.Session(`purge-${Date.now()}`).append(`Question ${CANARY}`, `Answer ${CANARY}`, { matterId: id, client: 'probe' })
  await attachments.add({ name: `canary-${CANARY}.txt`, buffer: Buffer.from(`Attachment ${CANARY}`), matterId: id })
  const folder = workspace.matterFolder(require('../src/workflows').matterLabel(id))
  workspace.writeFile(`${folder}/doc-${CANARY}.txt`, `Workspace ${CANARY}`)
  workspace.keepVersion(workspace.resolve(`${folder}/doc-${CANARY}.txt`))
  const analysisId = `an_${crypto.randomBytes(8).toString('hex')}`
  fs.mkdirSync(path.join(DATA, 'analyses'), { recursive: true })
  fs.writeFileSync(path.join(DATA, 'analyses', `${analysisId}.json`), JSON.stringify({ id: analysisId, matterId: id, document: { name: CANARY } }))
  fs.mkdirSync(path.join(DATA, 'batches'), { recursive: true })
  fs.writeFileSync(path.join(DATA, 'batches', `batch_${crypto.randomBytes(6).toString('hex')}.json`), JSON.stringify({ matterId: id, files: [{ file: `${folder}/doc-${CANARY}.txt` }] }))
  activity.start({ matterId: id, asked: `Question ${CANARY}` }).finish({})
  policy.audit({ action: 'model_call', matterId: id, provider: 'test' })

  const roots = { data: DATA, workspace: WORKSPACE }
  const before = scan(roots, id)
  assert.ok(before.some((r) => r.store === 'data:analyses' && r.canary > 0), 'analysis seeded')
  assert.ok(before.some((r) => r.store === 'data:sessions' && r.matterId > 0), 'session seeded')

  const dry = purgeManifest(id)
  const named = new Set(dry.stores.map((s) => s.store))
  for (const store of ['analyses', 'batches', 'attachments', 'activity', 'saved', 'sessions', 'workspace-history', 'workspace-folder', 'matter']) {
    assert.ok(named.has(store), `dry run names ${store}`)
  }
  assert.ok(dry.kept.some((k) => k.store === 'audit-log'), 'audit metadata is listed as kept')
  assert.strictEqual(matters.get(id)?.id, id, 'the dry run deletes nothing')

  const result = purge(id, { yes: true })
  assert.strictEqual(result.purged, true)
  assert.deepStrictEqual(result.stores.map((s) => [s.store, s.records]), dry.stores.map((s) => [s.store, s.records]), 'the manifest equals what was removed')
  assert.strictEqual(matters.get(id), null, 'matter entry gone')
  assert.strictEqual(policy.ruleFor(id).mode !== undefined, true, 'policy rule gone (default rule applies)')
  assert.ok(!JSON.stringify(policy.load().matters).includes(id), 'no policy rule left for the id')

  const after = scan(roots, id)
  const outsideAudit = after.filter((r) => r.store !== 'data:audit')
  assert.deepStrictEqual(outsideAudit.flatMap((r) => (r.canary ? [`${r.store} canary ${r.canary}`] : [])), [], 'no canary outside the audit log')
  assert.deepStrictEqual(outsideAudit.flatMap((r) => (r.matterId ? [`${r.store} id ${r.matterId}`] : [])), [], 'no matter id outside the audit log')
  const audit = after.find((r) => r.store === 'data:audit')
  assert.ok(audit && audit.matterId > 0 && audit.canary === 0, 'audit keeps metadata, never content')
})

test('purge refuses to delete without yes', () => {
  const m = matters.create({ title: `Kept ${CANARY}` })
  const r = purge(m.id)
  assert.strictEqual(r.purged, false)
  assert.strictEqual(matters.get(m.id)?.id, m.id)
})
