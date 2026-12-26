"use strict"
/**
 * Unit tests for desktop/electron/main/security.js and web-guard.js pure helpers,
 * plus static assertions for BrowserWindow webPreferences and built CSP config.
 * No Electron runtime required.
 *
 *   node --test desktop/test/security_webguard.test.js
 */

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const security = require('../electron/main/security')
const webGuard = require('../electron/main/web-guard')

const CLIENT_DIR = path.resolve(__dirname, '..', 'client')
const MAIN_JS = path.resolve(__dirname, '..', 'electron', 'main', 'main.js')
const VITE_CONFIG = path.resolve(__dirname, '..', 'client', 'vite.config.ts')

test('isSafeExternalUrl allows only safe http(s)/mailto URLs (no creds, no dangerous schemes)', () => {
  const allowed = [
    'https://example.com',
    'https://example.com/path?q=1#x',
    'http://example.com',
    'mailto:lawyer@example.com',
    'mailto:lawyer@example.com?subject=hi',
  ]
  for (const u of allowed) assert.strictEqual(security.isSafeExternalUrl(u), true, `should allow: ${u}`)

  const denied = [
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:text/html,<h1>x</h1>',
    'blob:https://example.com/abc',
    'smb://fileserver/share',
    'ftp://example.com/file',
    'chrome://settings',
    'about:blank',
    'https://user:pass@example.com/secret',
    'https://user@example.com/secret',
    'http://:pass@example.com/secret',
    'https://',
    '',
    'not a url',
    '   ',
  ]
  for (const u of denied) assert.strictEqual(security.isSafeExternalUrl(u), false, `should deny: ${u}`)
  // null/undefined/non-string coercion must not throw and must deny
  for (const u of [null, undefined, 42, {}]) assert.strictEqual(security.isSafeExternalUrl(u), false, `should deny non-string: ${String(u)}`)
})

test('externalUrlAllowed delegates to the same safe-external rule (no weaker reimplementation)', () => {
  assert.strictEqual(webGuard.externalUrlAllowed('https://example.com'), true)
  assert.strictEqual(webGuard.externalUrlAllowed('mailto:a@b.com'), true)
  assert.strictEqual(webGuard.externalUrlAllowed('https://user:pass@example.com'), false)
  assert.strictEqual(webGuard.externalUrlAllowed('file:///tmp/x'), false)
  assert.strictEqual(webGuard.externalUrlAllowed('javascript:alert(1)'), false)
})

test('isAppUrl allows only the app\'s own pages (client dir file:// or dev frontend origin)', () => {
  const opts = { clientDir: CLIENT_DIR, devFrontend: 'http://127.0.0.1:3000' }
  const index = path.join(CLIENT_DIR, 'index.html')
  const indexUrl = require('url').pathToFileURL(index).href

  // own file page
  assert.strictEqual(security.isAppUrl(indexUrl, opts), true, 'own index.html allowed')
  // dev frontend same origin
  assert.strictEqual(security.isAppUrl('http://127.0.0.1:3000/', opts), true)
  assert.strictEqual(security.isAppUrl('http://127.0.0.1:3000/some/route', opts), true)
  // file outside client dir
  const outside = require('url').pathToFileURL(path.resolve(CLIENT_DIR, '..', 'outside.html')).href
  assert.strictEqual(security.isAppUrl(outside, opts), false, 'file outside client dir denied')
  // different origin
  assert.strictEqual(security.isAppUrl('https://evil.example', opts), false)
  assert.strictEqual(security.isAppUrl('http://localhost:3000/', opts), false, 'different host/origin than devFrontend')
  // non-file without matching dev origin
  assert.strictEqual(security.isAppUrl('https://127.0.0.1:3000/', { clientDir: CLIENT_DIR }), false)
  // bad / missing
  assert.strictEqual(security.isAppUrl('', opts), false)
  assert.strictEqual(security.isAppUrl('not-a-url', opts), false)
  assert.strictEqual(security.isAppUrl(null, opts), false)
  // devFrontend with null origin is not trusted
  assert.strictEqual(security.isAppUrl('file:///tmp/x', { clientDir: CLIENT_DIR, devFrontend: 'file:///tmp' }), false)
})

test('isTrustedSender allows only the app\'s own top-level page (no subframes, no unknown sender)', () => {
  const opts = { clientDir: CLIENT_DIR, devFrontend: 'http://127.0.0.1:3000' }
  const indexUrl = require('url').pathToFileURL(path.join(CLIENT_DIR, 'index.html')).href

  const trusted = { senderFrame: { url: indexUrl, parent: null } }
  assert.strictEqual(security.isTrustedSender(trusted, opts), true)

  const trustedDev = { senderFrame: { url: 'http://127.0.0.1:3000/#/chat', parent: null } }
  assert.strictEqual(security.isTrustedSender(trustedDev, opts), true)

  // subframe must never get the bridge
  const subframe = { senderFrame: { url: indexUrl, parent: {} } }
  assert.strictEqual(security.isTrustedSender(subframe, opts), false, 'subframe denied')

  // wrong url
  const wrongUrl = { senderFrame: { url: 'https://evil.example', parent: null } }
  assert.strictEqual(security.isTrustedSender(wrongUrl, opts), false)

  // missing frame / sender
  assert.strictEqual(security.isTrustedSender({}, opts), false)
  assert.strictEqual(security.isTrustedSender(null, opts), false)
  assert.strictEqual(security.isTrustedSender({ senderFrame: null }, opts), false)
})

test('rendererRequestAllowed permits only local/loopback resources (blocks exfil to internet)', () => {
  const allowed = [
    'file:///app/index.html',
    'data:image/png;base64,abc',
    'blob:file:///abc',
    'devtools://devtools/bundled/index.html',
    'about:blank',
    'chrome-extension://abc/index.html',
    'http://127.0.0.1:8000/api/health',
    'http://localhost:18000/api/status',
    'https://127.0.0.1:8443/',
    'ws://127.0.0.1:8000/ws',
    'wss://localhost:8000/ws',
    'http://[::1]:8000/',
  ]
  for (const u of allowed) assert.strictEqual(webGuard.rendererRequestAllowed(u), true, `should allow: ${u}`)

  const denied = [
    'https://evil.example/image.png',
    'http://evil.example/',
    'https://127.0.0.1.evil.example/',
    'http://192.168.1.10:8000/',
    'ftp://127.0.0.1/file',
    'mailto:a@b.com',
    'javascript:alert(1)',
    '',
    'not-a-url',
  ]
  for (const u of denied) assert.strictEqual(webGuard.rendererRequestAllowed(u), false, `should deny: ${u}`)
})

test('navigationAllowed keeps the window on the app\'s own page (file or dev origin)', () => {
  const fileApp = require('url').pathToFileURL(path.join(CLIENT_DIR, 'index.html')).href
  assert.strictEqual(webGuard.navigationAllowed(fileApp, fileApp), true, 'same file allowed')
  // different file path denied
  const otherFile = require('url').pathToFileURL(path.join(CLIENT_DIR, 'other.html')).href
  assert.strictEqual(webGuard.navigationAllowed(otherFile, fileApp), false)
  // http not allowed when app is file
  assert.strictEqual(webGuard.navigationAllowed('https://evil.example', fileApp), false)

  const devApp = 'http://127.0.0.1:3000/'
  assert.strictEqual(webGuard.navigationAllowed('http://127.0.0.1:3000/#/chat', devApp), true, 'same dev origin allowed')
  assert.strictEqual(webGuard.navigationAllowed('http://127.0.0.1:3000/other', devApp), true)
  assert.strictEqual(webGuard.navigationAllowed('http://localhost:3000/', devApp), false, 'different origin denied')
  assert.strictEqual(webGuard.navigationAllowed('https://127.0.0.1:3000/', devApp), false, 'different scheme denied')
  assert.strictEqual(webGuard.navigationAllowed('file:///tmp/index.html', devApp), false)

  // bad inputs
  assert.strictEqual(webGuard.navigationAllowed('', fileApp), false)
  assert.strictEqual(webGuard.navigationAllowed(fileApp, ''), false)
  assert.strictEqual(webGuard.navigationAllowed('not-a-url', 'also-not-a-url'), false)
})

test('static: BrowserWindow webPreferences lock down the renderer (no nodeIntegration, isolated, sandboxed)', () => {
  const src = fs.readFileSync(MAIN_JS, 'utf8')
  // Find the webPreferences block roughly and assert required flags.
  assert.match(src, /webPreferences\s*:\s*\{/, 'webPreferences block exists')
  assert.match(src, /contextIsolation\s*:\s*true/, 'contextIsolation: true')
  assert.match(src, /nodeIntegration\s*:\s*false/, 'nodeIntegration: false')
  assert.match(src, /sandbox\s*:\s*true/, 'sandbox: true')
  assert.match(src, /webSecurity\s*:\s*true/, 'webSecurity: true')
  assert.match(src, /webviewTag\s*:\s*false/, 'webviewTag: false')
  assert.match(src, /navigateOnDragDrop\s*:\s*false/, 'navigateOnDragDrop: false')
  // preload is wired
  assert.match(src, /preload\s*:\s*path\.join\(__dirname,\s*'preload\.js'\)/, 'preload points to preload.js')
  // must not enable dangerous options
  assert.doesNotMatch(src, /nodeIntegration\s*:\s*true/)
  assert.doesNotMatch(src, /contextIsolation\s*:\s*false/)
  assert.doesNotMatch(src, /webSecurity\s*:\s*false/)
})

test('static: built CSP config denies remote sources and dangerous capabilities', () => {
  const src = fs.readFileSync(VITE_CONFIG, 'utf8')
  // Extract the CSP array/string by importing the file's constant shape statically.
  assert.match(src, /export const CSP\s*=\s*\[/, 'CSP constant exists')
  assert.match(src, /"default-src 'self' file:"/, 'default-src limited to self/file')
  assert.match(src, /"script-src 'self' file:"/, 'script-src limited to self/file')
  assert.match(src, /"object-src 'none'"/, 'object-src none')
  assert.match(src, /"base-uri 'self'"/, 'base-uri self')
  assert.match(src, /"form-action 'self'"/, 'form-action self')
  // connect-src must not allow arbitrary internet; only self + local legacy server
  assert.match(src, /"connect-src 'self' http:\/\/127\.0\.0\.1:18000 http:\/\/localhost:18000"/, 'connect-src limited to self + loopback legacy')
  // must not allow unsafe-eval or remote wildcards
  assert.doesNotMatch(src, /unsafe-eval/)
  assert.doesNotMatch(src, /script-src[^"]*https?:/)
  assert.doesNotMatch(src, /default-src[^"]*\*/)
  assert.doesNotMatch(src, /connect-src[^"]*\*|connect-src[^"]*https:(?!\/\/127\.0\.0\.1)/)
  // CSP is injected into built HTML
  assert.match(src, /contentSecurityPolicy\(\)/, 'CSP plugin wired')
  assert.match(src, /'http-equiv':\s*'Content-Security-Policy'/, 'CSP meta injection present')
})
