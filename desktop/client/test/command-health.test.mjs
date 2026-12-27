// First question must not dead-end (F-01/F-02/F-17): "/" and "/model" are
// commands, never chat — even before the engine's command list has loaded —
// and a model-down send is recognised so the chat can show its inline
// diagnosis + "Set up now" instead of the typed-/model loop.
// Bundles lib/commands.ts + lib/modelHealth.ts with esbuild (i18n stubbed:
// the logic under test never reads it).
//   node --test test/command-health.test.mjs
import test from 'node:test'
import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { build } from 'esbuild'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLIENT = path.resolve(HERE, '..')
const SIDECAR = path.resolve(CLIENT, '../..', 'sidecar/src/commands.js')

let cmds, health, turn
test.before(async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-cmd-'))
  const entry = path.join(out, 'entry.ts')
  fs.writeFileSync(entry, `
    export * as cmds from ${JSON.stringify(path.join(CLIENT, 'src/lib/commands.ts'))}
    export * as health from ${JSON.stringify(path.join(CLIENT, 'src/lib/modelHealth.ts'))}
    export * as turn from ${JSON.stringify(path.join(CLIENT, 'src/lib/turn.ts'))}
  `)
  const stubI18n = {
    name: 'stub-i18n',
    setup(b) {
      b.onResolve({ filter: /\/i18n$/ }, () => ({ path: 'i18n-stub', namespace: 'stub' }))
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
        contents: `export default { t: (k, d) => (typeof d === 'string' ? d : k), resolvedLanguage: 'en', language: 'en', getFixedT: () => (k, o) => o?.defaultValue || '' }`,
        loader: 'js',
      }))
    },
  }
  await build({ entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs', outfile: path.join(out, 'bundle.cjs'), nodePaths: [path.join(CLIENT, 'node_modules')], plugins: [stubI18n], logLevel: 'error' })
  ;({ cmds, health, turn } = createRequire(import.meta.url)(path.join(out, 'bundle.cjs')))
})

test('typed /model with no loaded command list is a command, never chat (F-02)', () => {
  assert.deepStrictEqual(cmds.resolveIntercept('/model', []), { kind: 'command', name: 'model', arg: '' })
  assert.deepStrictEqual(cmds.resolveIntercept('/model local', []), { kind: 'command', name: 'model', arg: 'local' })
  assert.deepStrictEqual(cmds.resolveIntercept('/MODEL', []), { kind: 'command', name: 'model', arg: '' })
})

test('bare / opens the menu, never a chat bubble (F-02)', () => {
  assert.deepStrictEqual(cmds.resolveIntercept('/', []), { kind: 'menu' })
  assert.strictEqual(cmds.menuQuery('/'), '')
  assert.ok(cmds.effectiveCommands([], 'en').length > 0, 'menu has entries before the engine list loads')
})

test('an unknown /word is intercepted (with a guess when close), never sent as a question', () => {
  const r = cmds.resolveIntercept('/xyztest foo', [])
  assert.strictEqual(r.kind, 'unknown')
  assert.strictEqual(r.name, 'xyztest')
  assert.strictEqual(r.arg, 'foo')
  assert.deepStrictEqual(cmds.resolveIntercept('/modl', []), { kind: 'unknown', name: 'modl', arg: '', guess: 'model' })
  assert.strictEqual(cmds.resolveIntercept('Welche Fristen gelten?', []).kind, 'chat')
})

test('loaded engine commands still win over the fallback list', () => {
  const loaded = [{ name: 'model', args: '', help: 'engine words', description: { en: 'engine words', de: 'engine words' }, surfaces: ['app'] }]
  assert.strictEqual(cmds.effectiveCommands(loaded, 'en'), loaded)
  assert.deepStrictEqual(cmds.resolveIntercept('/model', loaded), { kind: 'command', name: 'model', arg: '' })
  assert.strictEqual(cmds.resolveIntercept('/saved', loaded).kind, 'unknown')
})

test('fallback commands match the engine app-surface list verbatim (sidecar commands.js list())', () => {
  const { list } = createRequire(import.meta.url)(SIDECAR)
  const proj = (arr) => arr.map((c) => ({ name: c.name, args: c.args, help: c.help, description: c.description }))
  const en = list({ surface: 'app', lang: 'en' })
  assert.ok(en.some((c) => c.name === 'model') && en.length > 10, en.map((c) => c.name).join(','))
  assert.deepStrictEqual(proj(cmds.fallbackCommands('en')), proj(en))
  assert.deepStrictEqual(proj(cmds.fallbackCommands('de')), proj(list({ surface: 'app', lang: 'de' })))
})

test('malformed slash words are intercepted with a guess, never chat', () => {
  for (const bad of ['//model', '/model.', '/modél']) {
    const r = cmds.resolveIntercept(bad, [])
    assert.strictEqual(r.kind, 'unknown', bad)
    assert.strictEqual(r.guess, 'model', bad)
  }
  const spaced = cmds.resolveIntercept('/ model', [])
  assert.strictEqual(spaced.kind, 'unknown')
  assert.strictEqual(spaced.guess, 'model')
  assert.deepStrictEqual(cmds.resolveIntercept('/   ', []), { kind: 'menu' })
})

test('health from /api/status uses the merged one-health object (F-04/F-05/F-23, F-17)', () => {
  const up = health.healthFromStatus({ model: { health: { state: 'ready', reachable: true, providerId: 'local', modelId: 'qwen3:8b', modelTitle: 'Qwen3 8B', reason: { en: 'ready', de: 'bereit' } } } })
  assert.strictEqual(up.state, 'ready')
  assert.strictEqual(health.healthModelName(up), 'Qwen3 8B')
  const down = health.healthFromStatus({ model: { health: { state: 'installed-not-running', reachable: false, providerId: 'local', modelId: 'lotus-2', modelTitle: 'Lotus 2', reason: { en: 'not answering', de: 'antwortet nicht' } } } })
  assert.strictEqual(down.reachable, false)
  assert.strictEqual(health.healthDetail(down, 'en'), 'Lotus 2 — not answering')
  assert.strictEqual(health.healthFromStatus(null), null)
  assert.strictEqual(health.healthFromStatus({}), null)
})

test('model-down send errors classify as down; other faults do not (F-01)', () => {
  assert.strictEqual(health.isModelDownError(new Error('model unavailable: No local model installed')), true)
  assert.strictEqual(health.isModelDownError('llm spawn: No local model installed. Choose a provider'), true)
  assert.strictEqual(health.isModelDownError('local engine unavailable: not started'), true)
  assert.strictEqual(health.isModelDownError('HTTP 401 invalid key'), false)
  assert.strictEqual(health.isModelDownError(new Error('socket hang up')), false)
  assert.strictEqual(health.isNoLocalModelError('no local model installed'), true)
  assert.strictEqual(health.isNoLocalModelError('model unavailable: timeout'), false)
})

test('friendly() and the setup diagnosis classify model-down faults identically (one shared pattern set)', () => {
  // The i18n stub returns the translation key, so the branch taken is visible in the string.
  const down = ['model unavailable: No local model installed', 'llm spawn: No local model installed', 'model not loaded', 'no model configured', 'llama failed to start', 'llama.cpp returned no content', 'llama-server timed out', 'local engine unavailable: not started']
  for (const s of down) {
    assert.strictEqual(health.isModelDownError(s), true, s)
    assert.match(turn.friendly(new Error(s)), /^turn\.err\.(noLocal|notReady)$/, s)
  }
  const notDown = ['HTTP 401 invalid key', 'socket hang up', 'Your client-data rule does not allow this (POLICY_BLOCKED)']
  for (const s of notDown) assert.strictEqual(health.isModelDownError(s), false, s)
  assert.strictEqual(turn.friendly(new Error('socket hang up')), 'turn.err.network')
})

test('friendly() explains OpenRouter strict-routing 404s instead of showing raw JSON', () => {
  const msg = 'OpenRouter → HTTP 404: {"error":{"message":"No allowed providers are available for the selected model. Providers serving qwen/qwen3.5-9b-20260310: primeintellect, deepinfra"}}'
  assert.strictEqual(turn.friendly(new Error(msg)), 'turn.err.routerModel')
  const en = JSON.parse(fs.readFileSync(path.join(CLIENT, 'src/i18n/locales/en.json'), 'utf8'))
  const de = JSON.parse(fs.readFileSync(path.join(CLIENT, 'src/i18n/locales/de.json'), 'utf8'))
  assert.match(en.turn.err.routerModel, /strict settings/)
  assert.match(de.turn.err.routerModel, /strengen OpenRouter-Einstellungen/)
})

test('the new diagnosis/setup strings exist in both locales, and the dead /model advice is gone', () => {
  const en = JSON.parse(fs.readFileSync(path.join(CLIENT, 'src/i18n/locales/en.json'), 'utf8'))
  const de = JSON.parse(fs.readFileSync(path.join(CLIENT, 'src/i18n/locales/de.json'), 'utf8'))
  for (const loc of [en, de]) {
    assert.ok(loc.chat.modelDownWhy && loc.chat.setupNow, 'chat diagnosis keys')
    assert.ok(loc.modelPicker.notReady && loc.modelPicker.setupNow, 'chip keys')
    assert.ok(!/Prüfen Sie sie mit \/model|Check it with \/model/.test(loc.turn.err.notReady), 'dead advice removed')
  }
  assert.strictEqual(de.chat.setupNow, 'Jetzt einrichten')
  assert.strictEqual(de.modelPicker.notReady, 'KI nicht bereit')
})
