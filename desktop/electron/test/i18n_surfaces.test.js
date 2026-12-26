import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '../../..')
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8')

function assertNoEnglish(src, strings, label) {
  const hits = strings.filter((s) => src.includes(s))
  assert.deepEqual(hits, [], `${label} still contains English UI strings: ${hits.join(' | ')}`)
}

test('Grid surface is fully localized (no known English strings)', () => {
  const src = read('desktop/client/src/pages/Grid.tsx')
  assertNoEnglish(src, [
    'The review grid is available in the desktop app.',
    'Pick a matter in the sidebar first: the grid uses its documents.',
    'Rows are the matter\'s documents, columns are your questions.',
    'No grids for this matter yet.',
    'Open a grid on the left, or start a new one from a preset.',
    'Question for each document',
    'Options, comma-separated',
    'No dependency',
    'Remove column',
    'Save columns',
    'Create grid',
    'Rerun all',
    'Recompute every unlocked cell',
    'Save (locks)',
    'This quote does not appear in the document. Check before relying on the answer.',
    'Delete the grid',
    'quote not found',
    'NDA review',
    'Contract due diligence',
    'Lease review',
    '> New</button>',
    '> Cancel</button>',
    '> Run</button>',
    '> Columns</button>',
    '> Excel</button>',
    '> Lock</>',
    '> Unlock</>',
  ], 'Grid.tsx')
  // must use i18n
  assert.match(src, /useTranslation/)
  assert.match(src, /t\('grid\./)
})

test('Plans surface is fully localized (no known English strings)', () => {
  const src = read('desktop/client/src/pages/Plans.tsx')
  assertNoEnglish(src, [
    'Plans are available in the desktop app.',
    'Pick a matter in the sidebar first: the plan works on its documents.',
    'Review the steps. Remove what you don\'t want, then approve.',
    'Waiting for your decision.',
    'Describe the goal; OpenLex proposes steps from what it can do',
    'No plans for this matter yet.',
    'Propose a plan',
    'Approve & run',
    'Note for the next steps (optional)',
    'Remove step',
    '> Continue</button>',
    '> Stop</button>',
    'Report: {plan.report}',
  ], 'Plans.tsx')
  assert.match(src, /useTranslation/)
  assert.match(src, /t\('plans\./)
})

test('Analyse panel trust/copy uses i18n keys (no raw English regressions)', () => {
  // Analyse panel = the analysis card shown for /analyse results.
  const card = read('desktop/client/src/components/AnalysisCard.tsx')
  const research = read('desktop/client/src/pages/Research.tsx')
  // Trust copy must be wired to i18n (German value lives in de.json).
  assert.match(card, /t\('analysis\.aiNote'/)
  assert.match(card, /t\('analysis\.read'/)
  assert.match(card, /t\('analysis\.savedIn'/)
  // Analyse action label must be localized
  assert.match(research, /t\('chat\.analyse'/)
  assert.match(research, /t\('analysis\.choose'/)
  // No raw "Full analysis (/analyse)" button text outside t()
  assert.doesNotMatch(research, />\s*Full analysis \(\/analyse\)\s*</)
})

test('DE locale has grid and plans keys (F-07)', () => {
  const de = JSON.parse(read('desktop/client/src/i18n/locales/de.json'))
  const en = JSON.parse(read('desktop/client/src/i18n/locales/en.json'))
  for (const ns of ['grid', 'plans']) {
    assert.ok(de[ns] && typeof de[ns] === 'object', `de.json missing ${ns}`)
    assert.ok(en[ns] && typeof en[ns] === 'object', `en.json missing ${ns}`)
    const enKeys = Object.keys(en[ns]).sort()
    const deKeys = Object.keys(de[ns]).sort()
    assert.deepEqual(deKeys, enKeys, `de.json ${ns} keys must match en.json`)
    // no empty values
    for (const k of enKeys) {
      assert.ok(String(de[ns][k]).trim(), `de.json ${ns}.${k} is empty`)
      assert.ok(String(en[ns][k]).trim(), `en.json ${ns}.${k} is empty`)
    }
  }
  // spot-check key trust copy is German
  assert.match(de.grid.quoteMissing, /Zitat/)
  assert.match(de.grid.description, /Dokument/)
  assert.match(de.plans.description, /Nichts läuft/)
})
