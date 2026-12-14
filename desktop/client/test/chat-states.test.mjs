// Chat empty/loading/error/streaming states (P1-3, playbook §4): source-level
// pins for the empty CTAs + examples, the loading gate, the streaming
// stop/status, the three-part error copy, and the rendered ErrorBoundary
// fallback. Live-DOM equivalents (keyboard send/stop, screenshots) run in
// e2e/ui-audit.mjs.
//
//   node --test test/chat-states.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import url from 'node:url'
import { createRequire } from 'node:module'
import { build } from 'esbuild'

const here = path.dirname(url.fileURLToPath(import.meta.url))
const root = path.join(here, '..')
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8')
const en = JSON.parse(read('src/i18n/locales/en.json'))
const de = JSON.parse(read('src/i18n/locales/de.json'))

test('empty chat teaches: examples + set-up-AI / choose-matter CTAs on existing routes', () => {
  const tsx = read('src/pages/Research.tsx')
  assert.match(tsx, /data-testid="chat-examples"/)
  assert.match(tsx, /chat\.example3/)
  assert.match(tsx, /<Link to="\/setup" data-testid="empty-setup-cta"/)
  assert.match(tsx, /<Link to="\/matters" data-testid="empty-matter-cta"/)
  for (const k of ['setupCta', 'matterCta', 'examplesHint', 'example3', 'example3q']) {
    assert.ok(en.chat[k], `en chat.${k}`)
    assert.ok(de.chat[k], `de chat.${k}`)
  }
})

test('no flashed empty: the conversation shows a loading status before the empty state', () => {
  const tsx = read('src/pages/Research.tsx')
  assert.match(tsx, /loadingList && messages\.length === 0/)
  assert.match(tsx, /data-testid="chat-loading"/)
  assert.match(tsx, /messages\.length === 0 && hasEngine && !loadingList/)
})

test('streaming is visible and stoppable by keyboard, without relying on motion', () => {
  const tsx = read('src/pages/Research.tsx')
  assert.match(tsx, /data-testid="streaming-status"/)
  assert.match(tsx, /motion-safe:animate-pulse/, 'status dot honours reduced motion (no animation under prefers-reduced-motion)')
  assert.match(tsx, /data-testid="stop-button" aria-keyshortcuts="Escape"/, 'composer stop')
  assert.match(tsx, /data-testid="answer-stop-button" aria-keyshortcuts="Escape"/, 'answer stop (a real button, not a text link)')
  assert.match(tsx, /e\.key !== 'Escape' || e\.defaultPrevented \|\| perm \|\| check \|\| panelSetup/, 'global Esc-stop yields to dialogs and handled keys')
  assert.match(tsx, /document\.querySelector\('\[role="dialog"\], \[role="alertdialog"\], \[data-testid="palette"\], \[role="listbox"\]'\)/, 'global Esc-stop yields to any open dialog/palette/menu in the DOM, not only Esc targeted inside one')
})

test('chat and boundary errors use friendly three-part copy, never the raw message', () => {
  const research = read('src/pages/Research.tsx')
  assert.match(research, /data-testid="chat-error"/)
  assert.match(research, /chat\.errorTitle/)
  assert.match(research, /chat\.errorNext/)
  assert.match(research, /data-testid="no-engine"/)
  assert.match(research, /chat\.noEngineHelp/)
  for (const k of ['errorTitle', 'errorNext', 'noEngineHelp']) {
    assert.ok(en.chat[k], `en chat.${k}`)
    assert.ok(de.chat[k], `de chat.${k}`)
  }
  const boundary = read('src/components/ErrorBoundary.tsx')
  assert.match(boundary, /role="alert"/)
  assert.match(boundary, /friendly\(this\.state\.error\)/)
  assert.ok(!/\{\s*this\.state\.error/.test(boundary), 'raw error is never interpolated into the JSX')
  assert.match(boundary, /plain === clipped/, 'unrecognised errors (friendly() passthrough) fall back to the generic sentence, never the raw line')
  assert.ok(en.errorBoundary.title && en.errorBoundary.next && en.errorBoundary.generic, 'en errorBoundary copy')
  assert.ok(de.errorBoundary.title && de.errorBoundary.next && de.errorBoundary.generic, 'de errorBoundary copy')
})

test('browser fetch failures map to the plain-words network copy', () => {
  const turn = read('src/lib/turn.ts')
  assert.match(turn, /failed to fetch\|load failed/i)
  assert.match(read('src/pages/Research.tsx'), /a\.act = \{ \.\.\.a\.act, failed: true, steps: a\.act\.steps\.map\(\(s\) => \(s\.status === 'now' \? \{ \.\.\.s, failed: true \} : s\)\) \}/, 'catch-path errors mark the activity and its current step failed (no "Done" summary, no check on the last step)')
})

test('command notices carry a symbol (not colour alone) and plain-words errors', () => {
  const tsx = read('src/components/ChatCommands.tsx')
  assert.match(tsx, /data-testid="command-notice"/)
  assert.ok(!tsx.includes("say((err as Error).message, 'bad')"), 'no raw error text in notices')
  assert.ok((tsx.match(/say\(friendly\(err\), 'bad'\)/g) || []).length >= 5, 'notices use friendly()')
})

test('rendered ErrorBoundary fallback: what + plain reason + next step, no raw secret', async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-eb-'))
  try {
    const entry = path.join(out, 'entry.tsx')
    fs.writeFileSync(entry, `
      import { renderToStaticMarkup } from 'react-dom/server'
      import ErrorBoundary from ${JSON.stringify(path.join(root, 'src/components/ErrorBoundary.tsx'))}
      export { friendly } from ${JSON.stringify(path.join(root, 'src/lib/turn.ts'))}
      export const renderFallback = (msg: string) => {
        const eb: any = new ErrorBoundary({ children: null } as any)
        eb.state = { hasError: true, error: new Error(msg) }
        return renderToStaticMarkup(eb.render())
      }
    `)
    await build({ entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs', outfile: path.join(out, 'bundle.cjs'), jsx: 'automatic', nodePaths: [path.join(root, 'node_modules')], logLevel: 'error' })
    const { renderFallback, friendly } = createRequire(import.meta.url)(path.join(out, 'bundle.cjs'))
    const html = renderFallback('401 invalid key secret-xyz-123')
    assert.match(html, /role="alert"/)
    assert.match(html, /Something went wrong in this part of the app/, 'what happened')
    assert.match(html, /did not accept your key/, 'friendly plain-words reason (turn.err.badKey)')
    assert.match(html, /What to do next: try again/, 'what to do next')
    assert.match(html, /Try again/, 'retry action')
    assert.ok(!html.includes('secret-xyz-123'), 'the raw key/message never reaches the page')
    assert.ok(!html.includes('401 invalid'), 'the raw status/message is not shown')
    // An error friendly() does not recognise must not leak its raw first
    // line through the boundary fallback either: generic sentence instead.
    const unknown = renderFallback('Cannot read properties of undefined (reading secret-token-999)')
    assert.match(unknown, /An unexpected error occurred/, 'unrecognised errors get the generic reason')
    assert.ok(!unknown.includes('secret-token-999'), 'unrecognised raw message never reaches the page')
    assert.ok(!unknown.includes('Cannot read properties'), 'no raw TypeError text in the boundary')
    // Behavioural pin for the fetch-failure mapping (not just the regex).
    assert.match(friendly(new Error('Failed to fetch')), /could not be reached/, 'browser fetch failures map to the network copy')
  } finally {
    fs.rmSync(out, { recursive: true, force: true })
  }
})
