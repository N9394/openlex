// The harness's bounded stage helper: a rejection must read as failed, never
// as ok, and a hang must read as hung. Runnable without Electron or Playwright:
//   node --test desktop/electron/e2e/stage.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { stage } from './stage.mjs'

test('a resolved stage is ok', async () => {
  assert.equal(await stage('x', Promise.resolve('value'), 1000), 'ok')
})

test('a rejected stage is failed, not ok', async () => {
  assert.equal(await stage('x', Promise.reject(new Error('Timeout 30000ms exceeded')), 1000), 'failed')
})

test('a hanging stage is hung', async () => {
  // stage() unrefs its bound timer (it must never hold the app open), so the
  // test keeps the event loop alive itself until the bound can fire.
  const keepAlive = setTimeout(() => {}, 500)
  assert.equal(await stage('x', new Promise(() => {}), 50), 'hung')
  clearTimeout(keepAlive)
})
