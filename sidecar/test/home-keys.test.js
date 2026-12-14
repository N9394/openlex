/**
 * Home with a working folder and no matters yet (the broad-folder
 * "Use anyway" landing path, Polar item41 F2): rendering must not emit
 * React's unique-key warning. Ink's Text passes its children to the
 * ink-text host as one array, so nested Text elements inside a Home
 * Text need explicit keys. Own file: React dedupes key warnings per
 * process, so this must run in a fresh process to fail before the fix.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

test('home (folder set, no matters) renders without React unique-key warnings', async () => {
  const errors = []
  const orig = console.error
  console.error = (...args) => { errors.push(args.map(String).join(' ')) }
  try {
    const ink = await import('ink-testing-library')
    const React = await import('react')
    const { AppContext } = await import('../tui/context.mjs')
    const { Home } = await import('../tui/home.mjs')
    const ctx = {
      api: { matters: async () => ({ matters: [] }) },
      info: { status: { model: { loaded: true } }, providers: { active: 'local' } },
      folder: { path: '/home/tester', short: '~', documents: 3 },
      status: () => ({}),
      go: () => {}, quit: () => {}, replace: () => {}, back: () => {},
    }
    const r = ink.render(React.createElement(AppContext.Provider, { value: ctx }, React.createElement(Home)))
    for (let i = 0; i < 60 && !(r.lastFrame() || '').includes('No matters yet'); i++) await new Promise((res) => setTimeout(res, 30))
    const frame = r.lastFrame() || ''
    assert.ok(frame.includes('Working in'), `folder line renders:\n${frame}`)
    assert.ok(frame.includes('No matters yet'), `empty state renders:\n${frame}`)
    r.unmount()
  } finally {
    console.error = orig
  }
  const keyWarnings = errors.filter((e) => e.includes('unique') && e.includes('key'))
  assert.deepEqual(keyWarnings, [], `React key warnings:\n${keyWarnings.join('\n')}`)
})
