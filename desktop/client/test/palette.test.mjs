// Command palette a11y contract (P1-1): footer hint wording, polite live
// region announcing the result count, and a non-colour selected-row
// indicator (accent bar). Source-level pins because the client test runner
// has no DOM harness; the live-DOM equivalents run in e2e/ui-audit.mjs.
//
//   node --test test/palette.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import url from 'node:url'

const here = path.dirname(url.fileURLToPath(import.meta.url))
const root = path.join(here, '..')
const tsx = fs.readFileSync(path.join(root, 'src/components/CommandPalette.tsx'), 'utf8')
const research = fs.readFileSync(path.join(root, 'src/pages/Research.tsx'), 'utf8')
const commands = fs.readFileSync(path.join(root, 'src/lib/commands.ts'), 'utf8')
const turn = fs.readFileSync(path.join(root, 'src/lib/turn.ts'), 'utf8')
const draftCard = fs.readFileSync(path.join(root, 'src/components/DraftCard.tsx'), 'utf8')
const preload = fs.readFileSync(path.join(root, '../electron/main/preload.js'), 'utf8')
const en = JSON.parse(fs.readFileSync(path.join(root, 'src/i18n/locales/en.json'), 'utf8'))
const de = JSON.parse(fs.readFileSync(path.join(root, 'src/i18n/locales/de.json'), 'utf8'))

test('footer hint says move / Enter open / Esc close (EN) and mirrors in DE', () => {
  assert.match(tsx, /palette\.keys', '↑↓ move · Enter open · Esc close'/)
  assert.equal(en.palette.keys, '↑↓ move · Enter open · Esc close')
  assert.equal(de.palette.keys, '↑↓ bewegen · Enter öffnen · Esc schließen')
})

test('polite live region announces the result count', () => {
  assert.match(tsx, /aria-live="polite"[^>]*data-testid="palette-count"/)
  assert.match(tsx, /results\.length \? t\('palette\.count'/)
  assert.equal(en.palette.count, '{{count}} results')
  assert.equal(de.palette.count, '{{count}} Ergebnisse')
})

test('selected row carries a non-colour accent bar, not colour alone', () => {
  assert.match(tsx, /border-l-\[3px\]/)
  assert.match(tsx, /i === selected \? 'bg-accent\/10 border-accent'/)
  assert.match(tsx, /data-selected=\{i === selected \|\| undefined\}/)
})

test('argument commands prefill the composer instead of auto-running from the palette', () => {
  assert.match(commands, /ARGUMENT_COMMANDS = new Set\(\['analyse', 'investigate', 'diligence', 'draft'\]\)/)
  assert.match(commands, /commandPrefill = \(name: string\)[^\n]*`\/\$\{name\} `|commandPrefill[\s\S]{0,200}\/`\/\$\{name\} `/)
  assert.match(tsx, /needsArgumentCommand\(tg\.command\)[\s\S]{0,180}prefill: commandPrefill\(tg\.command\)/)
  assert.match(research, /if \(!a\.trim\(\) && needsArgumentCommand\(c\)\) \{[\s\S]{0,220}setInput\(commandPrefill\(c\)\)[\s\S]{0,160}inputRef\.current\?\.focus\(\)/)
  assert.match(research, /commandsRef\.current\?\.(?:run\(c, a\)|run\(c,a\))|commandsRef\.current\?\.run\(c, a\)/)
})

test('/draft with no argument and no attachment stays in the composer with a localized hint', () => {
  assert.match(research, /if \(name === 'draft' && !arg\.trim\(\) && !att\.length\) \{[\s\S]{0,260}setInput\('\/draft '\)[\s\S]{0,260}tools\.draftHint/)
  assert.equal(en.tools.draftHint, 'What should I draft? e.g. /draft a non-disclosure agreement between two companies, Austrian law — or attach a document to work on.')
  assert.equal(de.tools.draftHint, 'Was soll ich entwerfen? z. B. /draft eine Vertraulichkeitsvereinbarung zwischen zwei Unternehmen nach österreichischem Recht — oder hängen Sie ein Dokument an, das ich bearbeiten soll.')
})

test('friendly strips the Electron IPC wrapper and maps the empty-draft engine error', () => {
  assert.match(turn, /Error invoking remote method/)
  assert.match(turn, /Say what to draft/)
  assert.match(turn, /err\.draftNeed/)
  assert.match(preload, /Error invoking remote method 'lexvault:(?:engine|engineStream|engineStop)'/)
  assert.equal(en.turn.err.draftNeed, 'Say what to draft — for example: /draft a non-disclosure agreement between two companies, Austrian law — or attach a document to work on.')
  assert.equal(de.turn.err.draftNeed, 'Sagen Sie, was entworfen werden soll — zum Beispiel: /draft eine Vertraulichkeitsvereinbarung zwischen zwei Unternehmen nach österreichischem Recht — oder hängen Sie ein Dokument an, das bearbeitet werden soll.')
})

test('draft card shows where the draft belongs and offers Open folder', () => {
  assert.match(draftCard, /data-testid="draft-destination"/)
  assert.match(draftCard, /draft\.storedMatter/)
  assert.match(draftCard, /draft\.quickDraft/)
  assert.match(draftCard, /draft\.openFolder/)
  assert.match(draftCard, /\/api\/workspace\/reveal/)
  assert.match(draftCard, /Quick drafts/)
  assert.equal(en.draft.storedMatter, 'Stored in this matter')
  assert.equal(en.draft.quickDraft, 'Quick draft')
  assert.equal(en.draft.openFolder, 'Open folder')
  assert.equal(de.draft.storedMatter, 'In dieser Akte gespeichert')
  assert.equal(de.draft.quickDraft, 'Schnellentwurf')
  assert.equal(de.draft.openFolder, 'Ordner öffnen')
})
