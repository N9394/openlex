// F-04/F-05/F-23 single-source pins: chip, chat errors, model dialog,
// setup wizard and Diagnose must all derive their model story from the
// ONE health object (engine /api/status → model.health, built by
// sidecar/src/local_models.js health()). Source-level pins because the
// client runner has no DOM harness (same pattern as palette.test.mjs);
// the health logic itself is unit-tested in sidecar (model_health.test.js).
//
//   node --test test/model-health.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const read = (rel) => readFileSync(path.join(root, rel), 'utf8')
const picker = read('desktop/client/src/components/ModelPicker.tsx')
const setup = read('desktop/client/src/pages/Setup.tsx')
const diag = read('desktop/client/src/components/DependenciesTab.tsx')
const research = read('desktop/client/src/pages/Research.tsx')
const turn = read('desktop/client/src/lib/turn.ts')
const healthLib = read('desktop/client/src/lib/modelHealth.ts')
const en = JSON.parse(read('desktop/client/src/i18n/locales/en.json'))
const de = JSON.parse(read('desktop/client/src/i18n/locales/de.json'))

test('the health lib parses /api/status and enforces one active model', () => {
  assert.match(healthLib, /export function healthFromStatus/)
  assert.match(healthLib, /model\?\.health/)
  assert.match(healthLib, /export function singleActive/)
  assert.match(healthLib, /export function healthDetail/)
})

test('the engine serves model.health on /api/status (single source)', () => {
  const server = read('sidecar/src/server.js')
  assert.match(server, /localModels\.health\(llm\)/)
  assert.match(server, /health: modelHealth/)
})

test('chip: a down local model warns with the health reason, never a green claim', () => {
  assert.match(picker, /health: healthFromStatus\(st\)/)
  assert.match(picker, /info\.health && !info\.health\.reachable/)
  assert.match(picker, /healthDetail\(info\.health, lang\)/)
})

test('model dialog: list is single-active; download-first is off when a model is installed', () => {
  assert.match(picker, /setModels\(singleActive\(rows\)\)/)
  assert.match(picker, /rec\.installed \|\| hasInstalled/)
  assert.match(picker, /hasInstalled \? \[\] : det\.options\.filter/)
  assert.match(picker, /healthDetail\(health, lang\)/, 'dialog shows the one health line')
  assert.match(picker, /r\.name === h\.modelId/, 'dialog active row follows health.modelId')
  assert.match(picker, /o\.downloadable !== false/, 'download list excludes non-downloadable catalog entries (e.g. Lotus GGUF)')
  assert.match(picker, /rec\.why\[lang\]/, 'dialog shows the ranker why line')
  assert.match(setup, /rec\.why\[lang\]/, 'setup shows the ranker why line')
  assert.match(picker, /removeAskFile/, 'GGUF delete copy must not promise re-download')
  assert.match(picker, /licenceCheck/, 'non-Apache licence surfaced before download')
})

test('port 11434 owned by OpenLex is named OpenLex in dialog and setup, with a usable model', () => {
  assert.match(picker, /det\.ollama\.owner === 'openlex'/)
  assert.match(picker, /portOwnedByOpenLex/)
  assert.match(setup, /det\.ollama\.owner === 'openlex'/)
  assert.match(setup, /setup-use-installed/)
  assert.match(setup, /det\.gguf\?\.\[0\]/)
  assert.match(setup, /use\(openlexTarget\.name, openlexTarget\.title\)/, 'setup label and switch target are the same model')
  assert.ok(!/use\(det\.openlexModel\?\.name \|\| det\.gguf/.test(setup), 'setup no longer mixes label and target models')
  assert.match(picker, /det\.ollama\.owner !== 'openlex' && det\.port11434Owner !== 'openlex'/, 'install-Ollama block is owner-guarded')
})

test('Check again shows busy and result states (dialog and setup)', () => {
  for (const src of [picker, setup]) {
    assert.match(src, /disabled=\{checking\}/)
    assert.match(src, /Checking…/)
    assert.match(src, /checkedNow/)
  }
})

test('Diagnose: no hardcoded model; header and LLM row read the health object', () => {
  assert.ok(!diag.includes('qwen3.5:9b'), 'Diagnose still hardcodes qwen3.5:9b')
  assert.match(diag, /healthFromStatus\(st\)/)
  assert.match(diag, /healthDetail\(health, lang\)/)
  assert.match(diag, /healthModelName\(health\)/)
  assert.match(diag, /await engine\(\)\?\.call\('GET', '\/api\/status'\)/, 'Diagnose awaits health in the same tick')
})

test('chat errors: friendly() takes the health object and names the model + reason', () => {
  assert.match(turn, /export function friendly\(err: unknown, health\?:/)
  assert.match(turn, /err\.modelDown/)
  const sites = (research.match(/friendly\(err, modelHealthRef\.current\)/g) || []).length
  assert.ok(sites >= 5, `Research passes health at ${sites} error sites, expected >= 5`)
  assert.match(research, /modelHealthRef\.current = h/)
  assert.match(research, /applyEvent\(a\.act!, ev, at, modelHealthRef\.current\)/)
  assert.match(research, /loadHealth\(\) \/\/ fresh health/)
  assert.ok(turn.indexOf('err.modelDown') < turn.indexOf('err.network'), 'health branch must outrank the generic network branch')
})

test('supervisor /api/tags emits one real entry, not two size-0 placeholders', () => {
  const sup = read('desktop/electron/sidecars/supervisor.js')
  assert.ok(!sup.includes('OLLAMA_MODEL_FAST'), 'supervisor still emits the FAST placeholder entry')
  assert.match(sup, /models: \[\{ name, model: name, size,/)
})

test('new health copy exists in EN and DE', () => {
  assert.match(en.turn.err.modelDown, /\{\{name\}\}/)
  assert.match(de.turn.err.modelDown, /\{\{name\}\}/)
  for (const loc of [en, de]) {
    assert.ok(loc.modelPicker.portOwnedByOpenLex)
    assert.ok(loc.modelPicker.checking)
    assert.ok(loc.modelPicker.checkedNow)
    assert.ok(loc.modelPicker.nothingFound)
  }
  assert.match(read('docs/LOCAL_API.md'), /model\.health|one model-health object/)
})
