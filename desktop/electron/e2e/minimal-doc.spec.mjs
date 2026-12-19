// The minimal-document arm of the renderer-vs-bundle bisect (E2E_DOC=minimal):
// the same harness, the same window, the same web server - but the server
// serves one fixed HTML page instead of the built app. If this page commits
// and renders, the renderer works on this machine/runner and the stall is in
// the app bundle; if it stalls too, it is Electron/renderer/runner startup.
// The page-load line and the web request counts come from the harness log.
import { test, expect } from './harness.mjs'

test.skip(process.env.E2E_DOC !== 'minimal', 'set E2E_DOC=minimal to serve the fixed minimal document')

test('minimal document: a fixed one-line page loads in the same window', async ({ app }) => {
  const { page } = app
  await expect(page.locator('#minimal-doc')).toBeVisible({ timeout: 60_000 })
  console.log(`[minimal-doc] rendered url=${page.url()} text=${await page.locator('#minimal-doc').innerText()}`)
})
