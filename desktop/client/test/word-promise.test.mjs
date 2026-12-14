// F-25 census: the Word add-in does not load reliably in Word (audit
// 2026-12-14: no ribbon button after sideload, manifest points at
// https://localhost:18001 while the shipped engine served plain HTTP, the
// Add-Ins picker sat behind a Microsoft sign-in wall, and the app's Word
// link did nothing). Until a signed, discoverable manifest is verified in a
// fresh Word profile, no user-facing surface may promise it: no "Send to
// Word", no Word pane/status copy, no /word command, no Word guide.
//
// What stays (not promises of the add-in): exporting/reading .docx files
// ("Word" export buttons, "Export as Word") and labelling a historical
// record entry that came from Word (turn.window.word).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const read = (rel) => readFileSync(path.join(root, rel), 'utf8')

const LOCALE_DIR = path.join(root, 'desktop/client/src/i18n/locales')
const LOCALES = readdirSync(LOCALE_DIR).filter((f) => f.endsWith('.json')).sort()
function flatten(obj, prefix = '', out = {}) {
  for (const [k, v] of Object.entries(obj)) {
    const p = prefix ? `${prefix}.${k}` : k
    if (v && typeof v === 'object' && !Array.isArray(v)) flatten(v, p, out)
    else out[p] = v
  }
  return out
}
const locales = Object.fromEntries(LOCALES.map((f) => [f, flatten(JSON.parse(read(`desktop/client/src/i18n/locales/${f}`)))]))

// Locale keys whose only purpose was the Word pane affordance.
const FORBIDDEN_KEYS = [
  /\.sendToWord$/, /\.sentToWord$/, /\.noWord$/, /\.wordOn$/, /\.wordOff$/, /^hub\.insert$/,
]
// Present-tense promises in copy (EN + DE). Export/read wording ("Export as
// Word", "Alles als Word", "word for word", ".docx") deliberately not listed.
const FORBIDDEN_COPY = [
  /send to word/i, /sent to word/i, /an Word senden/i, /an Word gesendet/i,
  /word connected/i, /word not open/i, /Word verbunden/i, /Word ist nicht geöffnet/i,
  /word pane/i, /Word-Bereich/i, /insert in word/i, /in Word einfügen/i,
  /to the cursor in Word/i, /an die Cursorposition in Word/i,
  /terminal app and in Word/i, /Terminal-App und in Word dasselbe/i,
  /Word and the terminal app follow/i, /Word und die Terminal-App übernehmen/i,
  /Word's Settings/i, /in Word unter Einstellungen/i,
  /engine for the app and Word/i, /Engine für die App und Word/i,
  /terminal app and Word/i, /\(the terminal, Word/i, /in Word or the CLI/i,
  /when Word and Outlook are closed/i, /puts text at the cursor in Word/i,
]

test('no locale carries a Word-pane promise key or copy', () => {
  for (const [file, flat] of Object.entries(locales)) {
    for (const [key, value] of Object.entries(flat)) {
      assert.ok(!FORBIDDEN_KEYS.some((re) => re.test(key)), `${file}: forbidden key ${key}`)
      if (typeof value === 'string') {
        for (const re of FORBIDDEN_COPY) assert.ok(!re.test(value), `${file}: ${key} matches ${re}: ${value}`)
      }
    }
  }
})

test('app components expose no send-to-Word affordance (sidebar included)', () => {
  const files = [
    'desktop/client/src/components/Layout.tsx',
    'desktop/client/src/components/MatterPicker.tsx',
    'desktop/client/src/components/ExportButtons.tsx',
    'desktop/client/src/components/ChatCommands.tsx',
    'desktop/client/src/pages/Research.tsx',
    'desktop/client/src/pages/Hub.tsx',
    'desktop/client/src/pages/SkillsPanel.tsx',
    'desktop/client/src/pages/Settings.tsx',
    'desktop/client/src/pages/Record.tsx',
    'desktop/client/src/components/DraftCard.tsx',
    'desktop/client/src/lib/hub.ts',
  ]
  for (const rel of files) {
    const src = read(rel)
    for (const token of ['sendToWord', 'useWordLink', 'onWord', 'sentToWord', 'wordText']) {
      assert.ok(!src.includes(token), `${rel} still references ${token}`)
    }
    // Inline i18n fallbacks are copy too: no promise phrasing in code lines.
    for (const line of src.split('\n')) {
      if (/^\s*\/\//.test(line)) continue
      for (const re of FORBIDDEN_COPY) assert.ok(!re.test(line), `${rel} fallback copy matches ${re}: ${line.trim()}`)
    }
  }
})

test('the /word command is gone from the engine app surface', () => {
  const require = createRequire(import.meta.url)
  const commands = require(path.join(root, 'sidecar/src/commands.js'))
  const app = commands.list({ surface: 'app' })
  assert.ok(!app.some((c) => c.name === 'word'), 'app commands still list /word')
  const draft = app.find((c) => c.name === 'draft')
  assert.ok(draft && !/send to Word|an Word senden/i.test(draft.help), `/draft help still promises Word: ${draft?.help}`)
})

test('user docs carry no Word add-in promise', () => {
  assert.ok(!existsSync(path.join(root, 'docs/guides/word-add-in.md')), 'docs/guides/word-add-in.md still exists')
  const guides = readdirSync(path.join(root, 'docs/guides')).filter((f) => f.endsWith('.md'))
  // Strict sweep for the guides + screenshots; the README keeps one negated
  // "not included" note (checked specifically below), so it is swept only
  // for install instructions and guide links.
  for (const rel of [...guides.map((f) => `docs/guides/${f}`), 'docs/screenshots.md']) {
    const doc = read(rel)
    assert.ok(!doc.includes('](word-add-in.md)'), `${rel} still links the Word add-in guide`)
    assert.ok(!/sideload/i.test(doc), `${rel} still gives sideload instructions`)
    assert.ok(!/word pane/i.test(doc), `${rel} still describes a Word pane the user can open`)
    assert.ok(!/send to word|sent to word/i.test(doc), `${rel} still promises sending text into Word`)
    // Any remaining capital-W "Word" in a guide must be a file-format mention
    // (.docx reading/exporting), never the add-in. New legit mentions extend
    // this allowlist consciously.
    const FILE_FORMAT = [/Word, PDF/, /Word translation/, /or Word\./, /Word report/, /Word file/, /in Word and PDF exports/]
    for (const line of doc.split('\n')) {
      if (/\bWord\b/.test(line)) assert.ok(FILE_FORMAT.some((re) => re.test(line)), `${rel}: unallowlisted Word mention: ${line.trim()}`)
    }
  }
  const readmeDoc = read('README.md')
  assert.ok(!readmeDoc.includes('](word-add-in.md)'), 'README still links the Word add-in guide')
  assert.ok(!/sideload/i.test(readmeDoc), 'README still gives sideload instructions')
  const readme = read('README.md')
  assert.ok(!readme.split('\n').slice(0, 10).some((l) => /in \*\*Microsoft Word\*\*/.test(l)), 'README hero still promises Word')
  assert.ok(!/\| \*\*Word add-in\*\*/.test(readme), 'README table still lists a Word add-in')
  assert.ok(!readme.includes('word-pane.png'), 'README still shows a Word pane screenshot')
  // The Word add-in installers (package-mac/win stage add-in/ and sideload
  // the manifest) must not be presented under the "not included" note.
  assert.ok(!readme.includes('package-win.sh'), 'README still points at the Word plugin installer (package-win.sh)')
  assert.ok(!readme.includes('package-mac.sh'), 'README still points at the Word plugin installer (package-mac.sh)')
  const localApi = read('docs/LOCAL_API.md')
  assert.match(localApi, /no shipped build can open it/, 'LOCAL_API does not frame the Word pane as dormant')
  assert.ok(!/when Word isn't already running/i.test(localApi), 'LOCAL_API still says the desktop app starts the engine when Word is not running it')
  assert.ok(!/puts text at the cursor in Word/i.test(localApi), 'LOCAL_API still promises insert-text into Word')
  assert.ok(!/when Word and Outlook are closed/i.test(localApi), 'LOCAL_API keepalive still framed on Word/Outlook closing')
  assert.ok(!/app ↔ Word/i.test(localApi), 'LOCAL_API hub heading still promises an app↔Word link')
  const started = read('docs/guides/getting-started.md')
  assert.ok(!/\*\*Word add-in\*\*/.test(started), 'getting-started still lists the Word add-in as a way in')
})

test('legitimate .docx export wording survives the cut', () => {
  assert.match(locales['en.json']['documentView.exportDocx'] || '', /Word/)
  assert.match(read('desktop/client/src/components/ExportButtons.tsx'), /docx: 'Word'/)
  // A historical record entry may still be labelled as coming from Word.
  assert.strictEqual(locales['en.json']['turn.window.word'], 'Word')
})
