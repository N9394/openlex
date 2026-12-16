/**
 * The desktop App's LLM proxy must accept the same model folders as the
 * engine's model picker (sidecar/src/local_models.js). The picker detects a
 * GGUF in a legacy install folder (C:\lexvault-test\models and friends),
 * writes ~/.lexvault/local-model.json and switches the provider to local;
 * the proxy then re-validates that path against its own narrower list and
 * silently ignores the choice - the "detected, selected, still 503" dead end.
 *
 * No Electron needed.
 *
 *   node --test desktop/electron/test/local_choice.test.js
 */
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

// LOCAL_CHOICE is resolved when supervisor.js loads: point the data dir at a
// throw-away folder before requiring it.
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-choice-'))
process.env.LEXVAULT_DATA_DIR = ROOT

const Supervisor = require('../sidecars/supervisor')
const ENGINE = path.join(__dirname, '..', '..', '..', 'sidecar', 'src')
const lm = require(path.join(ENGINE, 'local_models.js'))

const ggufIn = (dir, name = 'lotus-2-reasoning-q4km.gguf') => {
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, name)
  fs.writeFileSync(file, 'GGUF')
  return file
}
const supervisor = () => new Supervisor({
  paths: { models: path.join(ROOT, 'app-models'), engine: ENGINE },
  license: {},
  modelPath: null,
})

test('a GGUF in a legacy folder the picker scans is used by the proxy', () => {
  // The engine announced this folder (run/app.json modelsDir, a legacy install).
  const legacy = path.join(ROOT, 'legacy-models')
  const file = ggufIn(legacy)
  fs.mkdirSync(path.join(ROOT, 'run'), { recursive: true })
  fs.writeFileSync(path.join(ROOT, 'run', 'app.json'), JSON.stringify({ modelsDir: legacy }))
  fs.writeFileSync(path.join(ROOT, 'local-model.json'), JSON.stringify({ file }))

  const s = supervisor()
  s._applyLocalChoice()
  assert.strictEqual(s._llmModelPath, file, 'the picker choice must reach the llama-server spawn')
})

test('the proxy accepts every folder the picker scans', () => {
  const dirs = Supervisor.localModelDirs({ models: path.join(ROOT, 'app-models'), engine: ENGINE }, ROOT).map((d) => path.resolve(d))
  for (const dir of lm.modelDirs()) assert.ok(dirs.includes(path.resolve(dir)), `missing picker folder ${dir}`)
})

test('the Windows legacy folder from the PC evidence is in the shared list', () => {
  const dirs = lm.legacyModelDirs('win32', { LOCALAPPDATA: 'C:\\Users\\nicol\\AppData\\Local' }, 'C:\\Users\\nicol')
  assert.ok(dirs.includes('C:\\lexvault-test\\models'))
})

test('a GGUF outside every model folder is still refused, and named honestly', async () => {
  const outside = path.join(ROOT, 'elsewhere')
  const file = ggufIn(outside)
  fs.writeFileSync(path.join(ROOT, 'local-model.json'), JSON.stringify({ file }))
  const s = supervisor()
  s._applyLocalChoice()
  assert.ok(!s._llmModelPath)
  assert.match(String(s._localChoiceIssue), /outside the model folders/)
  await assert.rejects(s._ensureLLMRunning(), /No local model installed.*not used.*outside the model folders/s)
})

test('without the engine the proxy keeps its own two folders (no crash)', () => {
  const dirs = Supervisor.localModelDirs({ models: path.join(ROOT, 'app-models') }, ROOT).map((d) => path.resolve(d))
  assert.deepStrictEqual(dirs, [path.resolve(path.join(ROOT, 'app-models', 'llm')), path.resolve(path.join(ROOT, 'models'))])
})

test.after(() => fs.rmSync(ROOT, { recursive: true, force: true }))
