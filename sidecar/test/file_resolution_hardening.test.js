"use strict"
/**
 * P0 residual (26271365c7b7 review): strict file resolution for draft/batch/
 * playbook/plan ingress. Outside absolute paths must be refused; matter paths
 * and working-folder paths must still work.
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-fr-'))
process.env.LEXVAULT_DATA_DIR = DATA

const outside = path.join(os.tmpdir(), `outside-${Date.now()}.txt`)
const matterDocs = path.join(DATA, 'MatterDocs')
let matterId, draft, batch, wf, wfd, folder, plan

test.before(() => {
  fs.writeFileSync(outside, 'TOP SECRET OUTSIDE')
  fs.mkdirSync(matterDocs, { recursive: true })
  fs.writeFileSync(path.join(matterDocs, 'inside.txt'), 'inside matter doc')
  const ws = require('../src/workspace')
  ws.setBase(path.join(DATA, 'workspace'))
  const m = require('../src/matters').create({ title: 'Matter A', number: 'A-1' })
  matterId = m.id
  require('../src/library').addFolder(matterDocs, m.id)
  draft = require('../src/draft')
  batch = require('../src/batch')
  wf = require('../src/workflows')
  wfd = require('../src/workflows_docs')
  folder = require('../src/folder')
  plan = require('../src/plan')
})
test.after(() => { try { fs.rmSync(DATA, { recursive: true, force: true }) } catch {} try { fs.rmSync(outside, { force: true }) } catch {} })

test('draft.create refuses an outside absolute file path', async () => {
  await assert.rejects(() => draft.create({ matterId, files: [outside] }), /not in this matter|may not read/i)
})

test('draft.create accepts a matter document by name', async () => {
  const d = await draft.create({ matterId, files: ['inside.txt'] })
  assert.equal(d.kind, 'draft')
  assert.match(d.versions[0].text, /inside matter doc/)
})

test('batch.resolveFiles refuses an outside absolute file path', () => {
  assert.throws(() => batch.resolveFiles({ matterId, files: [outside] }), /not in this matter|may not read/i)
})

test('batch.resolveFiles accepts a matter document by name', () => {
  const out = batch.resolveFiles({ matterId, files: ['inside.txt'] })
  assert.equal(out.length, 1)
  assert.match(out[0], /inside\.txt$/)
})

test('draftPlaybook refuses an outside absolute file path', async () => {
  await assert.rejects(() => wf.draftPlaybook({ matterId, files: [outside] }), /not in this matter|may not read/i)
})

test('runTranslate refuses an outside absolute file path by default', async () => {
  await assert.rejects(() => wfd.runTranslate({ matterId, file: outside, target: 'en' }), /not in this matter|may not read/i)
})

test('runCompare refuses an outside absolute file path by default', async () => {
  await assert.rejects(() => wfd.runCompare({ matterId, fileA: outside, fileB: outside }), /not in this matter|may not read/i)
})

test('runTranslate accepts a working-folder file when run in folder context', async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-fr-work-'))
  const f = path.join(work, 'doc.txt')
  fs.writeFileSync(f, 'Hallo Welt')
  // strict resolve allows working folder via folder.tryLocate inside folder.run
  await folder.run(work, async () => {
    // It will resolve the path (pass strict gate) then may fail later on LLM;
    // we only assert it did NOT fail with the path-resolution error.
    const err = await wfd.runTranslate({ matterId, file: f, target: 'en' }).then(() => null, (e) => e)
    if (err) assert.doesNotMatch(err.message, /not in this matter|may not read/i)
  })
  fs.rmSync(work, { recursive: true, force: true })
})

test('plan.cleanSteps drops absolute path not in matter documents', () => {
  const pl = {
    id: 'p_test1', matterId, goal: 't', status: 'proposed', createdAt: new Date().toISOString(),
    steps: [], notes: [], documents: [],
  }
  const planDir = path.join(DATA, 'plans')
  fs.mkdirSync(planDir, { recursive: true })
  fs.writeFileSync(path.join(planDir, 'p_test1.json'), JSON.stringify(pl))
  assert.throws(() => plan.update('p_test1', { steps: [{ kind: 'translate', args: { file: outside, target: 'en' } }] }), /no usable steps|dropped|not in this matter/i)
})

test('plan.cleanSteps keeps absolute path that is a known matter document', () => {
  const inside = path.join(matterDocs, 'inside.txt')
  const pl = { id: 'p_test2', matterId, goal: 't', status: 'proposed', createdAt: new Date().toISOString(), steps: [], notes: [], documents: [inside] }
  const planDir = path.join(DATA, 'plans')
  fs.mkdirSync(planDir, { recursive: true })
  fs.writeFileSync(path.join(planDir, 'p_test2.json'), JSON.stringify(pl))
  const updated = plan.update('p_test2', { steps: [{ kind: 'translate', args: { file: inside, target: 'en' } }] })
  assert.equal(updated.steps.length, 1)
  assert.equal(updated.steps[0].args.file, inside)
})

test('batch folder walk skips a symlink escaping the picked folder', () => {
  const pick = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-fr-pick-'))
  fs.writeFileSync(path.join(pick, 'legit.txt'), 'legit')
  try { fs.symlinkSync(outside, path.join(pick, 'escape.txt')) } catch { fs.rmSync(pick, { recursive: true, force: true }); return }
  const out = batch.resolveFiles({ folder: pick, matterId })
  assert.ok(out.some((f) => f.endsWith('legit.txt')), 'the picked folder itself still works')
  assert.ok(!out.some((f) => f.endsWith('escape.txt')), 'the escaping symlink is not read')
  fs.rmSync(pick, { recursive: true, force: true })
})

test('plan.cleanSteps drops a skill step whose file is outside the matter', () => {
  const pl = { id: 'p_test3', matterId, goal: 't', status: 'proposed', createdAt: new Date().toISOString(), steps: [], notes: [], documents: [] }
  const planDir = path.join(DATA, 'plans')
  fs.mkdirSync(planDir, { recursive: true })
  fs.writeFileSync(path.join(planDir, 'p_test3.json'), JSON.stringify(pl))
  assert.throws(() => plan.update('p_test3', { steps: [{ kind: 'skill', args: { skill: 'analyse', file: outside } }] }), /no usable steps/)
})
