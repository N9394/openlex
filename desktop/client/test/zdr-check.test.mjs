// The zero-retention check must be honest: GET /api/providers/retention is a
// read of the remembered state (#424), so an explicit "Check again" has to ask
// AWS through the Bedrock connection test (no text sent, no cost) and the UI
// must show when the answer was checked. Source-level pin (the client runner
// has no DOM harness), same pattern as model-health.test.mjs.
//
//   node --test test/zdr-check.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const read = (rel) => readFileSync(path.join(root, rel), 'utf8')
const picker = read('desktop/client/src/components/ModelPicker.tsx')
const en = JSON.parse(read('desktop/client/src/i18n/locales/en.json'))
const de = JSON.parse(read('desktop/client/src/i18n/locales/de.json'))

test('the check button asks AWS live instead of re-reading the cached GET', () => {
  assert.ok(!picker.includes('/api/providers/retention?provider=bedrock'), 'the check must not call the read-only GET')
  assert.match(picker, /call\('POST', '\/api\/providers\/test', \{ provider: 'bedrock' \}\)/)
  assert.match(picker, /setRetention\(\{ mode: r\.retention\.mode, confirmed: !!r\.retention\.confirmed, checkedAt: r\.retention\.checkedAt \}\)/)
})

test('the retention line shows when it was checked, or that it never was', () => {
  assert.match(picker, /modelPicker\.zdrCheckedAt/)
  assert.match(picker, /new Date\(retention\.checkedAt\)\.toLocaleString/)
  assert.match(picker, /modelPicker\.zdrNeverChecked/)
})

test('both UI languages have the new words with the same placeholder', () => {
  for (const [lang, words] of [['en', en], ['de', de]]) {
    assert.ok(words.modelPicker.zdrCheckedAt, `${lang}: zdrCheckedAt missing`)
    assert.match(words.modelPicker.zdrCheckedAt, /\{\{when\}\}/, `${lang}: zdrCheckedAt placeholder`)
    assert.ok(words.modelPicker.zdrNeverChecked, `${lang}: zdrNeverChecked missing`)
  }
})
