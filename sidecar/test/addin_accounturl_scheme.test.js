"use strict"
/**
 * Regression: add-in statusCard must not render unsafe accountUrl schemes.
 * Evidence: research/openlex-addin-md-link-scheme-evidence-v1-2026-12-17.md
 * (lic.accountUrl=javascript:alert(1) rendered as clickable href).
 *
 *   node --test sidecar/test/addin_accounturl_scheme.test.js
 */

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const SRC = path.resolve(__dirname, '..', '..', 'add-in', 'taskpane.js')
const src = fs.readFileSync(SRC, 'utf8')

function extractFn(name) {
  const m = src.match(new RegExp(`function\\s+${name}\\s*\\(([^)]*)\\)\\s*\\{([\\s\\S]*?)\\n  \\}`))
  if (!m) return null
  // eslint-disable-next-line no-new-func
  return new Function(m[1], m[2])
}

test('accountUrl href uses scheme allowlist (no raw lic.accountUrl in href)', () => {
  // Old unsafe pattern must be gone.
  assert.doesNotMatch(src, /href="\$\{escHtml\(lic\.accountUrl\)\}"/, 'raw lic.accountUrl must not be interpolated into href')
  // Safe helper must be used for accountUrl rendering.
  assert.match(src, /function\s+safeHttpUrl\s*\(/, 'safeHttpUrl helper missing')
  assert.match(src, /safeHttpUrl\(lic\.accountUrl\)/, 'accountUrl must be validated via safeHttpUrl')
})

test('safeHttpUrl allows only http/https and rejects unsafe schemes', () => {
  const safeHttpUrl = extractFn('safeHttpUrl')
  assert.ok(safeHttpUrl, 'safeHttpUrl function not found in taskpane.js')

  // allowed
  assert.strictEqual(safeHttpUrl('https://example.com/account'), 'https://example.com/account')
  assert.strictEqual(safeHttpUrl('http://example.com/account'), 'http://example.com/account')

  // blocked unsafe schemes
  for (const bad of [
    'javascript:alert(1)',
    'JAVASCRIPT:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'file:///etc/passwd',
    'vbscript:msgbox(1)',
    'blob:https://example.com/abc',
    '//evil.example',
    '/relative',
    '',
    '   ',
  ]) {
    assert.strictEqual(safeHttpUrl(bad), '', `must reject: ${bad}`)
  }
  // non-string / missing
  assert.strictEqual(safeHttpUrl(null), '')
  assert.strictEqual(safeHttpUrl(undefined), '')
})
