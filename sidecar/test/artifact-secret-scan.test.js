"use strict"
/**
 * Artifact secret-pattern scan (spec: PrismNoir
 * research/openlex-release-artifact-secret-scan-spec-v1-2026-12-18.md).
 * Proves clean fixture PASS and planted secret classes FAIL. No secrets printed.
 *
 *   node --test test/artifact-secret-scan.test.js
 */
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const { scanArtifactDir } = require('../../scripts/scan-artifact-secrets.js')

function mk(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}
function write(root, rel, content) {
  const p = path.join(root, rel)
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, content)
}
function ids(report) {
  return report.hits.map((h) => h.pattern_id)
}

test('clean artifact fixture passes (includes public_key.pem allowlist)', () => {
  const root = mk('ol-scan-clean-')
  write(root, 'sidecar/src/app.js', '"use strict"\nmodule.exports = { ok: true }\n')
  write(root, 'sidecar/package.json', '{"name":"openlex-sidecar","version":"0.0.0"}\n')
  write(root, 'docs/README.txt', 'no secrets here\n')
  // public_key.pem is an explicit allowlist case (spec: public key only)
  write(root, 'public_key.pem', '-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA\n-----END PUBLIC KEY-----\n')
  const report = scanArtifactDir(root)
  assert.strictEqual(report.result, 'PASS', JSON.stringify(report.hits))
  assert.deepStrictEqual(report.hits, [])
})

test('code-name references without populated values pass (allowlist)', () => {
  const root = mk('ol-scan-coderef-')
  // Source code mentioning secret names/fields is allowed when no populated value is present.
  write(root, 'sidecar/src/secrets.js', [
    '"use strict"',
    "const SERVICE = 'openlex'",
    "const id = process.env.OPENLEX_KEY_OPENAI",
    "function get(access_token) { return access_token }",
    "const names = ['source-ansvar', 'source-piste', 'source-ansvar-client']",
    "module.exports = { SERVICE, id, get, names }",
    '',
  ].join('\n'))
  const report = scanArtifactDir(root)
  assert.strictEqual(report.result, 'PASS', JSON.stringify(report.hits))
})

test('P02 dotenv file fails', () => {
  const root = mk('ol-scan-env-')
  write(root, 'sidecar/src/app.js', 'ok\n')
  write(root, '.env', 'OPENAI_API_KEY=not-empty\n')
  const report = scanArtifactDir(root)
  assert.strictEqual(report.result, 'FAIL')
  assert.ok(ids(report).includes('P02'))
})

test('P03 private key block fails', () => {
  const root = mk('ol-scan-pk-')
  write(root, 'certs/server.pem', '-----BEGIN PRIVATE KEY-----\nMIIBVwIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEA\n-----END PRIVATE KEY-----\n')
  const report = scanArtifactDir(root)
  assert.strictEqual(report.result, 'FAIL')
  assert.ok(ids(report).includes('P03'))
})

test('P07 dpapi secret blob fails', () => {
  const root = mk('ol-scan-dpapi-')
  write(root, 'secrets/source-ansvar.dpapi', Buffer.from([1, 2, 3, 4, 5, 6]))
  const report = scanArtifactDir(root)
  assert.strictEqual(report.result, 'FAIL')
  assert.ok(ids(report).includes('P07'))
})

test('P08 plaintext token file fails', () => {
  const root = mk('ol-scan-token-')
  write(root, 'token', 'plaintext-session-token-value\n')
  const report = scanArtifactDir(root)
  assert.strictEqual(report.result, 'FAIL')
  assert.ok(ids(report).includes('P08'))
})

test('P05 populated access_token JSON fails', () => {
  const root = mk('ol-scan-oauth-')
  write(root, 'config/oauth.json', JSON.stringify({
    access_token: 'acc_fake_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890abcd',
    refresh_token: 'refresh_fake_1234567890abcdefghijklmnop',
  }))
  const report = scanArtifactDir(root)
  assert.strictEqual(report.result, 'FAIL')
  const got = ids(report)
  assert.ok(got.includes('P05') || got.includes('P11'))
})

test('P01 populated env assignment fails', () => {
  const root = mk('ol-scan-assign-')
  write(root, 'config.txt', 'OPENLEX_API_KEY=FAKEKEY_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456\n')
  const report = scanArtifactDir(root)
  assert.strictEqual(report.result, 'FAIL')
  assert.ok(ids(report).includes('P01'))
})

test('P10 service account JSON fails', () => {
  const root = mk('ol-scan-sa-')
  write(root, 'sa.json', JSON.stringify({ type: 'service_account', private_key_id: 'abc123', client_email: 'svc@example.iam.gserviceaccount.com' }))
  const report = scanArtifactDir(root)
  assert.strictEqual(report.result, 'FAIL')
  assert.ok(ids(report).includes('P10'))
})

test('P08 hub.token filename fails', () => {
  const root = mk('ol-scan-hub-')
  write(root, 'run/hub.token', '0123456789abcdef0123456789abcdef\n')
  const report = scanArtifactDir(root)
  assert.strictEqual(report.result, 'FAIL')
  assert.ok(ids(report).includes('P08'))
})

test('report redacts values (no raw secret in redacted_context)', () => {
  const root = mk('ol-scan-redact-')
  const secret = 'sk_live_SUPERSECRET_VALUE_1234567890'
  write(root, 'config.txt', `OPENLEX_API_KEY=${secret}\n`)
  const report = scanArtifactDir(root)
  assert.strictEqual(report.result, 'FAIL')
  const blob = JSON.stringify(report)
  assert.ok(!blob.includes(secret), 'raw secret leaked into report')
  assert.ok(blob.includes('[REDACTED]'))
})

test('invalid path returns INVALID RUN / exit 2', () => {
  const report = scanArtifactDir('/tmp/does-not-exist-openlex-scan')
  assert.strictEqual(report.result, 'INVALID RUN')
  const { exitCodeFor } = require('../../scripts/scan-artifact-secrets.js')
  assert.strictEqual(exitCodeFor(report.result), 2)
})

test('P06 false positive: ALL_CAPS placeholder name in Bearer is not flagged', () => {
  const root = mk('ol-scan-p06-placeholder-')
  // Exact false-positive shapes from clean-build evidence (v1-2026-12-18, 68327c3):
  // docs/guides/cloud-key.md and sidecar/src/providers/bedrock_retention.js
  write(root, 'docs/guides/cloud-key.md', 'curl -H "Authorization: Bearer ADMIN_BEDROCK_API_KEY" https://example.invalid\n')
  write(root, 'sidecar/src/providers/bedrock_retention.js', "const cmd = `curl -H \"Authorization: Bearer ADMIN_BEDROCK_API_KEY\" -d '{}'`\n")
  const report = scanArtifactDir(root)
  assert.strictEqual(report.result, 'PASS', JSON.stringify(report.hits))
  assert.deepStrictEqual(report.hits, [])
})

test('P06 real Bearer token is still detected (no regression)', () => {
  const root = mk('ol-scan-p06-real-')
  // Real-looking token (mixed case + digits) must still FAIL.
  write(root, 'leak.txt', 'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.REALPAYLOAD.SIGNATURE123\n')
  const report = scanArtifactDir(root)
  assert.strictEqual(report.result, 'FAIL', JSON.stringify(report.hits))
  assert.ok(ids(report).includes('P06'))
})
