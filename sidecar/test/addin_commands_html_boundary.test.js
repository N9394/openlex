"use strict"
/**
 * Static regression: add-in/commands.html must not drift from the add-in
 * security boundary (CSP + same-origin sidecar endpoint, no hardcoded HTTP).
 *
 * Evidence: research/openlex-addin-js-boundary-census-v1-2026-12-17.md
 *   - commands.html missing CSP meta
 *   - commands.html hardcodes http://127.0.0.1:18001 fetch
 *
 *   node --test test/addin_commands_html_boundary.test.js
 */

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const ADDIN = path.join(__dirname, '..', '..', 'add-in')
const read = (name) => fs.readFileSync(path.join(ADDIN, name), 'utf8')

const EXPECTED_CSP = "default-src 'self'; script-src 'self' https://appsforoffice.microsoft.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' https://appsforoffice.microsoft.com; frame-src 'self' https://*.officeapps.live.com https://*.office.com https://*.office.net https://*.microsoft.com https://*.sharepoint.com; object-src 'none'; base-uri 'self'; form-action 'self'"

test('commands.html has CSP meta consistent with taskpane/outlook', () => {
  const html = read('commands.html')
  const taskpane = read('taskpane.html')
  const outlook = read('outlook.html')

  // taskpane and outlook must keep the reference CSP (guard the baseline)
  assert.ok(taskpane.includes(`content="${EXPECTED_CSP}"`), 'taskpane.html reference CSP missing')
  assert.ok(outlook.includes(`content="${EXPECTED_CSP}"`), 'outlook.html reference CSP missing')

  // commands.html must carry the same CSP
  assert.ok(
    html.includes('http-equiv="Content-Security-Policy"'),
    'commands.html missing Content-Security-Policy meta',
  )
  assert.ok(
    html.includes(`content="${EXPECTED_CSP}"`),
    'commands.html CSP must match taskpane/outlook CSP',
  )
})

test('commands.html uses same-origin sidecar endpoint (no hardcoded HTTP localhost)', () => {
  const html = read('commands.html')

  // No hardcoded insecure localhost endpoint.
  assert.ok(
    !html.includes('http://127.0.0.1:18001'),
    'commands.html must not hardcode http://127.0.0.1:18001',
  )

  // Must derive the sidecar base from the page origin (same-origin pattern).
  assert.match(
    html,
    /window\.location\.origin/,
    'commands.html must derive sidecar base from window.location.origin',
  )

  // Must still target the analyze endpoint.
  assert.match(
    html,
    /\/api\/document\/analyze/,
    'commands.html must call /api/document/analyze',
  )
})
