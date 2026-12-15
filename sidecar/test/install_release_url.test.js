"use strict"
/**
 * Both installers must refuse a release URL that is not https, with plain
 * http allowed only for a loopback host served from this computer (the
 * install tests) and never with credentials (userinfo) in the URL.
 * install.sh and install.ps1 parse the host instead of prefix-matching,
 * so http://127.0.0.1:8766@evil.example/ - whose real host is
 * evil.example - does not pass as loopback, and any userinfo@host form is
 * refused outright. The runtime arms (plain http non-loopback, userinfo
 * form) live in scripts/test-install-app.sh and .ps1 and run on macOS,
 * Linux and Windows CI; this file is the source-level pin that also runs
 * on Linux, so the guard cannot be dropped or reordered after $Base is
 * first used for a download without a test failing here too.
 *
 *   node --test test/install_release_url.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const path = require('path')

const ROOT = path.resolve(__dirname, '..', '..')
const ps1 = fs.readFileSync(path.join(ROOT, 'scripts', 'install.ps1'), 'utf8')
const sh = fs.readFileSync(path.join(ROOT, 'scripts', 'install.sh'), 'utf8')

// The decision the installers' release-URL guards implement.
function guardAllows(url) {
  let u
  try {
    u = new URL(url)
  } catch {
    return false
  }
  if (u.username || u.password) return false
  if (u.protocol === 'https:') return u.hostname !== ''
  if (u.protocol === 'http:' && ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(u.hostname)) return true
  return false
}

test('https and loopback http release URLs pass; non-local http and userinfo are refused', () => {
  for (const u of [
    'https://github.com/N9394/openlex/releases/download/v9.9.9',
    'https://mirror.example/releases',
    'http://127.0.0.1:8766/good',
    'http://localhost:8766/good',
    'http://[::1]:8766/good',
    'HTTP://LOCALHOST:8766/good',
  ]) {
    assert.ok(guardAllows(u), `should pass: ${u}`)
  }
  for (const u of [
    'http://evil.example/release',
    'http://github.com/N9394/openlex/releases/download/v9.9.9',
    'http://127.0.0.1.evil.example:8766/release',
    'http://localhost.evil.example:8766/release',
    'http://127.0.0.1:8766@evil.example/release',
    'http://127.0.0.1:8766@127.0.0.1:8766/good',
    'https://user@github.com/N9394/openlex/releases/download/v9.9.9',
    'http://0.0.0.0:8766/release',
    'ftp://127.0.0.1:8766/release',
    'file:///tmp/release',
    '//evil.example/release',
    'not a url',
  ]) {
    assert.ok(!guardAllows(u), `should be refused: ${u}`)
  }
})

test('install.ps1 parses $Base as a URI and allows only https or loopback http, no userinfo', () => {
  assert.match(ps1, /\[Uri\]::TryCreate\(\$Base, \[UriKind\]::Absolute, \[ref\]\$BaseUri\)/)
  assert.match(ps1, /OPENLEX_RELEASE_URL is not a valid absolute URL - not installing/)
  assert.match(ps1, /\$BaseUri\.UserInfo -or \$Base -match ':\/\/\[\^\/\?#\]\*@'/)
  assert.match(ps1, /OPENLEX_RELEASE_URL must not contain credentials \(userinfo@host\) - not installing/)
  assert.match(ps1, /\$Loopback = @\('127\.0\.0\.1', 'localhost', '::1', '\[::1\]'\) -contains \$BaseUri\.Host/)
  assert.match(ps1, /\$BaseUri\.Scheme -eq 'https' -or \(\$BaseUri\.Scheme -eq 'http' -and \$Loopback\)/)
  assert.match(ps1, /OPENLEX_RELEASE_URL must use https \(http is loopback-only, for a release served from this computer\) - not installing/)
  assert.match(ps1, /Fail "OPENLEX_RELEASE_URL must use https - not installing/)
})

test('the install.ps1 guard runs after $Base is resolved and before it is used for any download', () => {
  const baseAt = ps1.indexOf('$Base = if ($env:OPENLEX_RELEASE_URL)')
  const guardAt = ps1.indexOf('OPENLEX_RELEASE_URL is not a valid absolute URL')
  const tmpAt = ps1.indexOf('$Tmp = Join-Path')
  const installAt = ps1.indexOf('if ($WantCli) { Install-Cli }')
  assert.ok(baseAt !== -1, '$Base assignment not found')
  assert.ok(guardAt !== -1, 'guard not found')
  assert.ok(guardAt > baseAt, 'guard must run after $Base is resolved from OPENLEX_RELEASE_URL')
  assert.ok(guardAt < tmpAt, 'guard must run before the installer creates its temp folder and downloads')
  assert.ok(guardAt < installAt, 'guard must run before Install-Cli/Install-App download anything')
  // No $Base download between the assignment and the guard.
  const between = ps1.slice(baseAt, guardAt)
  assert.ok(!/Invoke-WebRequest|Invoke-RestMethod/.test(between), 'a download uses $Base before the guard')
})

test('install.sh applies the same parsed-host guard with the same refusals', () => {
  assert.match(sh, /OPENLEX_RELEASE_URL must not contain credentials \(userinfo@host\)/)
  assert.match(sh, /127\.0\.0\.1\|localhost\|\\\[::1\\\]\) PROTO=/)
  assert.match(sh, /OPENLEX_RELEASE_URL must use https \(http is loopback-only, for a release served from this computer\)/)
  assert.match(sh, /OPENLEX_RELEASE_URL must use https — not installing/)
  assert.match(sh, /--proto =https --tlsv1\.2/)
})

test('install.ps1 stays plain ASCII (PowerShell 5.1 reads it as Latin-1)', () => {
  assert.ok(/^[\x00-\x7F]*$/.test(ps1), 'install.ps1 contains non-ASCII bytes')
})
