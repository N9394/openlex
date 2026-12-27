// Simple model selector in the desktop picker: a visible one-click list of
// friendly model names for the active provider (no ids, links or endpoints
// to type), with the technical settings kept behind the gear.
//
//   node --test test/model-selector.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..', '..', '..')
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')

const picker = read('desktop/client/src/components/ModelPicker.tsx')
const en = JSON.parse(read('desktop/client/src/i18n/locales/en.json'))
const de = JSON.parse(read('desktop/client/src/i18n/locales/de.json'))

test('the picker shows a one-click model list for the active provider', () => {
  assert.match(picker, /data-testid="model-selector"/)
  assert.match(picker, /data-testid="model-choice"/)
  assert.match(picker, /data-model=\{c\.id\}/)
  assert.match(picker, /data-free=\{c\.free \? '1' : undefined\}/)
  assert.match(picker, /t\('modelPicker\.chooseModel', 'Choose a model'\)/)
  assert.match(picker, /t\('modelPicker\.chooseModelHelp', 'One click changes the model\. Keys and endpoints stay under the gear if you need them\.'\)/)
  // Choosing a model persists it as the provider's model override and activates that provider.
  assert.match(picker, /call\('POST', '\/api\/providers', \{ active: p\.id, provider: p\.id, overrides: \{ model: modelId \} \}\)/)
  // The active choice is marked, and the cloud notice still comes first.
  assert.match(picker, /aria-pressed=\{current\}/)
  assert.match(picker, /if \(!p\.local && !p\.noticeSeen\) \{ setPendingModel\(\{ id: modelId, label \}\); setNotice\(p\); return \}/)
})

test('the picker scrapes the provider list, searches within it and highlights free endpoints', () => {
  assert.match(picker, /\/api\/providers\/models\?provider=\$\{encodeURIComponent\(providerId\)\}\$\{refresh \? '&refresh=1' : ''\}/)
  assert.match(picker, /data-testid="model-search"/)
  assert.match(picker, /data-testid="model-free-only"/)
  assert.match(picker, /data-testid="free-warning"/)
  assert.match(picker, /`\$\{c\.label\} \$\{c\.id\} \$\{providerLabelOf\(c\)\}`\.toLowerCase\(\)\.includes\(q\)/)
  assert.match(picker, /freeOnly && !c\.free/)
  assert.match(picker, /data-testid="model-refresh"/)
  assert.match(picker, /t\('modelPicker\.freeWarning', 'Free endpoints can store or train on what you send\. Use them only for public or anonymised text\.'\)/)
})

test('the selector can call every provider endpoint and search all models together', () => {
  assert.match(picker, /data-testid="model-provider"/)
  assert.match(picker, /<option value="all">\{t\('modelPicker\.allProviders', 'All AI services'\)\}<\/option>/)
  assert.match(picker, /groups\.flatMap\(\(g\) => list\.filter\(\(p\) => p\.group === g && p\.kind !== 'local'\)\)/)
  assert.match(picker, /const targetId = c\.provider \|\| \(scope !== 'all' \? scope : active\)/)
  assert.match(picker, /onClick=\{\(\) => targetProvider && selectModel\(targetProvider, c\.id, c\.label\)\}/)
  assert.match(picker, /providerLabelOf\(c\)/)
})

test('the gear shows a dropdown of model names instead of a raw model-id field', () => {
  assert.match(picker, /showModel && choices\.length > 0[\s\S]{0,1200}<select id=\{`model-\$\{p\.id\}`\}/)
  assert.match(picker, /choices\.map\(\(c\) => <option key=\{c\.id\} value=\{c\.id\}>\{c\.label\}<\/option>\)/)
  assert.match(picker, /t\('modelPicker\.otherModel', 'Other model \(advanced\)'\)/)
  // The OpenAI-compatible custom endpoint / address fields remain only where needed.
  assert.match(picker, /const showUrl = p\.id === 'azure' \|\| p\.id === 'custom' \|\| p\.id === 'local-server'/)
})

test('model selector strings exist in both locales', () => {
  for (const loc of [en, de]) {
    for (const k of ['chooseModel', 'chooseModelHelp', 'current', 'nowUsingModel', 'otherModel', 'providerScope', 'allProviders', 'searchModels', 'freeOnly', 'freeBadge', 'freeWarning', 'refreshModels', 'loadingModels', 'modelCount', 'freeCount', 'noModelMatch', 'catalogFallback']) {
      assert.ok(loc.modelPicker[k] && loc.modelPicker[k].trim(), `modelPicker.${k}`)
    }
  }
  assert.notEqual(en.modelPicker.chooseModel, de.modelPicker.chooseModel)
})
