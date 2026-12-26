// The chat outcome follows the one rule the AI record uses (F-11):
// a recoverable error is not a failed run, and a failed run stays failed
// even when the lawyer then pressed Stop. Bundles lib/turn.ts with esbuild
// (i18n stubbed: the real module needs a browser).
//   node --test test/turn.test.mjs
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

let turn
test.before(async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-turn-'))
  const entry = path.join(out, 'entry.ts')
  fs.writeFileSync(entry, `export * as turn from ${JSON.stringify(path.join(CLIENT, 'src/lib/turn.ts'))}\n`)
  const stubI18n = {
    name: 'stub-i18n',
    setup(b) {
      b.onResolve({ filter: /(^|\/)i18n(\/index)?$/ }, (a) => (a.path.includes('react-i18next') ? null : { path: 'i18n-stub', namespace: 'stub' }))
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
        contents: `export default { t: (k, o) => (o && o.defaultValue) || k, resolvedLanguage: 'en', language: 'en' }`,
        loader: 'js',
      }))
    },
  }
  await build({ entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs', outfile: path.join(out, 'bundle.cjs'), nodePaths: [path.join(CLIENT, 'node_modules')], plugins: [stubI18n], logLevel: 'error' })
  turn = createRequire(import.meta.url)(path.join(out, 'bundle.cjs')).turn
})

test('runOutcome: failed beats stopped beats done (the record rule)', () => {
  assert.strictEqual(turn.runOutcome({ failed: true, stopped: true }), 'failed')
  assert.strictEqual(turn.runOutcome({ failed: true, stopped: false }), 'failed')
  assert.strictEqual(turn.runOutcome({ failed: false, stopped: true }), 'stopped')
  assert.strictEqual(turn.runOutcome({ failed: false, stopped: false }), 'done')
})

test('a recoverable error does not fail the run; a fatal one does', () => {
  const t0 = 1000
  const a = turn.startActivity(t0)
  const rec = turn.applyEvent(a, { type: 'error', message: 'one part failed', recoverable: true }, t0 + 10)
  assert.strictEqual(rec.failed, false)
  assert.strictEqual(turn.runOutcome(turn.endActivity(rec, t0 + 20)), 'done')
  const fat = turn.applyEvent(a, { type: 'error', message: 'boom' }, t0 + 10)
  assert.strictEqual(fat.failed, true)
  assert.strictEqual(turn.runOutcome(turn.endActivity(fat, t0 + 20, true)), 'failed', 'failed wins even if Stop was pressed after')
})

test('a rejected stream ends failed in the chat line, like finish({error}) in the record', () => {
  const a = turn.failActivity(turn.startActivity(1000), 2000)
  assert.strictEqual(turn.runOutcome(a), 'failed')
  assert.match(turn.summaryLine(a), /^! /)
})
