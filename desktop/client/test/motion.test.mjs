// JS smooth-scroll sites must honour prefers-reduced-motion (follow-up to P2-1,
// whose CSS block cannot reach scrollIntoView). Bundles src/lib/motion.ts with
// esbuild (comes with Vite) and checks it under a fake window.matchMedia, then
// audits src/ for any un-gated `behavior: 'smooth'`.
//   node --test test/*.test.mjs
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

let motion
test.before(async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-motion-'))
  const entry = path.join(out, 'entry.ts')
  fs.writeFileSync(entry, `export * from ${JSON.stringify(path.join(CLIENT, 'src/lib/motion.ts'))}\n`)
  await build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: path.join(out, 'bundle.cjs'),
    nodePaths: [path.join(CLIENT, 'node_modules')],
    logLevel: 'error',
  })
  motion = createRequire(import.meta.url)(path.join(out, 'bundle.cjs'))
})

function withMedia(reduced, fn) {
  const prev = globalThis.window
  globalThis.window = {
    matchMedia: (q) => ({ matches: reduced && q.includes('prefers-reduced-motion'), media: q }),
  }
  try {
    return fn()
  } finally {
    globalThis.window = prev
  }
}

test('smooth scrolling is off under prefers-reduced-motion and unchanged otherwise', () => {
  withMedia(true, () => {
    assert.equal(motion.prefersReducedMotion(), true)
    assert.equal(motion.scrollBehavior(), 'instant')
  })
  withMedia(false, () => {
    assert.equal(motion.prefersReducedMotion(), false)
    assert.equal(motion.scrollBehavior(), 'smooth')
  })
})

test('no window.matchMedia keeps the smooth default', () => {
  const prev = globalThis.window
  globalThis.window = {}
  try {
    assert.equal(motion.prefersReducedMotion(), false)
    assert.equal(motion.scrollBehavior(), 'smooth')
  } finally {
    globalThis.window = prev
  }
})

test('scrollToElement passes the options through and tolerates a null element', () => {
  const calls = []
  const el = { scrollIntoView: (opts) => calls.push(opts) }
  withMedia(true, () => motion.scrollToElement(el, { block: 'center' }))
  withMedia(false, () => motion.scrollToElement(el, { block: 'center' }))
  motion.scrollToElement(null)
  assert.deepEqual(calls, [
    { block: 'center', behavior: 'instant' },
    { block: 'center', behavior: 'smooth' },
  ])
})

test('audit: no un-gated smooth scroll in client src', () => {
  const offenders = []
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      const p = path.join(dir, name)
      if (fs.statSync(p).isDirectory()) walk(p)
      else if (
        /\.(ts|tsx)$/.test(name) &&
        !p.endsWith(path.join('lib', 'motion.ts'))
      ) {
        if (/behavior:\s*['"]smooth['"]/.test(fs.readFileSync(p, 'utf8'))) offenders.push(p)
      }
    }
  }
  walk(path.join(CLIENT, 'src'))
  assert.deepEqual(
    offenders,
    [],
    `use scrollToElement from lib/motion instead: ${offenders.join(', ')}`,
  )
})
