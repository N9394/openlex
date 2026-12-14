// F-06 pins: an analysis run may only read "Done/Fertig" when findings
// were actually rendered. A failing engine (thrown stream error, error
// event, or a stream that ends with zero analyses) must fail the
// activity — failed step in the list, honest ended-early summary, error
// on the chat error surface — and the success notification must not fire.
// Source-level pins because the client runner has no DOM harness (same
// pattern as model-health.test.mjs); the engine-side failure is pinned
// behaviourally in sidecar analysis.test.js.
//
//   node --test test/analyse-honest.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const read = (rel) => readFileSync(path.join(root, rel), 'utf8')
const turn = read('desktop/client/src/lib/turn.ts')
const research = read('desktop/client/src/pages/Research.tsx')
const en = JSON.parse(read('desktop/client/src/i18n/locales/en.json'))
const de = JSON.parse(read('desktop/client/src/i18n/locales/de.json'))

test('summaryLine: Fertig/Done requires rendered findings (count > 0, shown)', () => {
  assert.match(turn, /export function summaryLine\(act: Activity, findings\?: number\)/, 'analyse turns pass a findings count')
  assert.match(turn, /findings === 0/, 'zero findings reads as ended early, never finished')
  assert.match(turn, /analysesCount/, 'the success line shows the rendered-analyses count')
  assert.equal(en.turn.analysesCount, '{{count}} analyses')
  assert.equal(de.turn.analysesCount, '{{count}} Analysen')
})

test('runAnalyse: a thrown stream error fails the activity, not only the error line', () => {
  assert.match(research, /if \(!a\.error\) a\.act = applyEvent\(a\.act!, \{ type: 'error', message: rawMsg \}/, 'catch folds the error into the activity (failed step + failed summary), once')
})

test('runAnalyse: a quiet zero-findings end synthesizes the honest failure', () => {
  assert.match(research, /analysis\.noFindings/, 'zero rendered analyses surface the no-findings error')
  assert.match(research, /!\(a\.analyses \|\| \[\]\)\.length && !a\.error/, 'only when nothing was rendered and no error was seen')
  assert.ok(en.analysis.noFindings && de.analysis.noFindings, 'noFindings localized en+de')
})

test('runAnalyse: the ready notification fires only with rendered analyses; the panel passes the count', () => {
  assert.match(research, /analysesSeen > 0/, 'notification gated on rendered analyses')
  assert.match(research, /m\.analyses \|\| m\.analysisIds \? \(m\.analyses\?\.\length \|\| 0\) \+ \(m\.analysisIds\?\.\length \|\| 0\) : undefined/, 'summaryLine receives the rendered-findings count for analyse turns')
})

test('applyEvent: a tool_failed step is a failed step (steps cannot all-complete on failure)', () => {
  assert.match(turn, /ev\.kind === 'tool_failed'/, 'tool failures mark the step failed')
})
