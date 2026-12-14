// Settings a11y contract (P1-2): labelled fieldsets in DataRule, the
// LawSources key label association, Settings choice-group labels and panel
// rhythm, helper-text token (R4). Source-level pins (no DOM harness in the
// client test runner); live-DOM equivalents run in e2e/ui-audit.mjs.
//
//   node --test test/settings-a11y.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import url from 'node:url'

const here = path.dirname(url.fileURLToPath(import.meta.url))
const root = path.join(here, '..')
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8')
const en = JSON.parse(read('src/i18n/locales/en.json'))
const de = JSON.parse(read('src/i18n/locales/de.json'))

test('DataRule groups its options in labelled fieldsets', () => {
  const tsx = read('src/components/DataRule.tsx')
  assert.ok((tsx.match(/<fieldset/g) || []).length >= 3, 'at least 3 fieldsets')
  for (const k of ['data.modeLegend', 'data.servicesLegend', 'data.optionsLegend']) assert.ok(tsx.includes(k), k)
  assert.equal(en.data.modeLegend, 'Where client data may go')
  assert.ok(de.data.modeLegend && de.data.servicesLegend && de.data.optionsLegend, 'DE legends present')
})

test('helper text uses the R4 token (cream-dark), not antique, in settings surfaces', () => {
  const dataRule = read('src/components/DataRule.tsx')
  assert.ok(!dataRule.includes('text-xs text-antique'), 'DataRule helpers')
  const law = read('src/components/LawSources.tsx')
  assert.ok(!/text-xs text-antique(?! underline| hover)/.test(law), 'LawSources helpers')
  const picker = read('src/components/ModelPicker.tsx')
  assert.ok(!picker.includes('text-antique/80') && !picker.includes('text-antique/90'), 'ModelPicker descriptive text')
})

test('LawSources key input is programmatically labelled', () => {
  const tsx = read('src/components/LawSources.tsx')
  assert.match(tsx, /htmlFor="law-key"/)
  assert.match(tsx, /<input id="law-key" type="password"/)
})

test('Settings panels share one rhythm and name their choice groups', () => {
  const tsx = read('src/pages/Settings.tsx')
  assert.ok(!tsx.includes('space-y-5'), 'no space-y-5 drift')
  assert.ok((tsx.match(/role="group" aria-labelledby=/g) || []).length >= 4, 'four labelled groups')
})
