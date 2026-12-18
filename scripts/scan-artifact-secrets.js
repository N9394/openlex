#!/usr/bin/env node
/**
 * Scan a release-artifact directory for secret-pattern hits.
 *
 * Spec: research/openlex-release-artifact-secret-scan-spec-v1-2026-12-18.md
 * (PrismNoir). No new deps. Never prints secret values.
 *
 * Usage:
 *   node scripts/scan-artifact-secrets.js <artifact-dir> [--json]
 *
 * Exit: 0 = PASS, 1 = FAIL/REVIEW REQUIRED, 2 = INCONCLUSIVE/INVALID RUN
 */
'use strict'

const fs = require('fs')
const path = require('path')

const PUBLIC_KEY_BASENAME = 'public_key.pem'
const PRIVATE_KEY_RE = /-----BEGIN (?:RSA |EC |OPENSSH |PGP |)?PRIVATE KEY-----/
const PUBLIC_KEY_RE = /-----BEGIN (?:RSA |EC |OPENSSH |)?PUBLIC KEY-----/

const PLACEHOLDER_RE = /^(|<[^>]+>|\$\{[^}]+\}|xxx+|your[_-].*|example.*|changeme|todo|replace.*|token|secret|null|undefined|\.\.\.|none|n\/a)$/i

function redact(value) {
  if (value == null) return ''
  const s = String(value)
  if (s.length <= 8) return '[REDACTED]'
  return s.slice(0, 4) + '[REDACTED]' + s.slice(-4)
}

function redactContext(text, index, len) {
  const start = Math.max(0, index - 20)
  const end = Math.min(text.length, index + len + 20)
  const before = text.slice(start, index)
  const after = text.slice(index + len, end)
  return before.replace(/\s+/g, ' ') + '[REDACTED]' + after.replace(/\s+/g, ' ')
}

function isPlaceholder(value) {
  if (value == null) return true
  const v = String(value).trim().replace(/^['"]|['"]$/g, '')
  if (PLACEHOLDER_RE.test(v) || v.length < 8) return true
  // ALL_CAPS_SNAKE_CASE placeholder names like ADMIN_BEDROCK_API_KEY / YOUR_API_TOKEN.
  // Real bearer/API secrets are not pure uppercase-name tokens.
  if (/^[A-Z][A-Z0-9_]{7,}$/.test(v) && /(?:^|_)(KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|BEARER|APIKEY|PLACEHOLDER|EXAMPLE|DUMMY|FAKE|SAMPLE|REDACTED|CHANGEME|XXX)(_|$)/.test(v)) return true
  return false
}

function isHighEntropy(value) {
  const v = String(value).trim().replace(/^['"]|['"]$/g, '')
  if (v.length < 20) return false
  if (PLACEHOLDER_RE.test(v)) return false
  if (/^[A-Fa-f0-9]{32,}$/.test(v)) return true
  if (/^[A-Za-z0-9_\-]{28,}={0,2}$/.test(v)) return true
  if (/^[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+$/.test(v)) return true
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[_\-+/=]/].filter((r) => r.test(v)).length
  return v.length >= 24 && classes >= 3
}

function walk(dir, out = []) {
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch (err) {
    out.push({ __error: `readdir failed: ${err.code || err.message}`, __path: dir })
    return out
  }
  for (const e of entries) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p, out)
    else out.push(p)
  }
  return out
}

function isProbablyText(buf) {
  if (!buf || buf.length === 0) return true
  const sample = buf.subarray(0, Math.min(buf.length, 4096))
  let suspicious = 0
  for (const b of sample) {
    if (b === 0) return false
    if (b < 7 || (b > 13 && b < 32) || b === 127) suspicious++
  }
  return suspicious / sample.length < 0.1
}

function rel(root, file) {
  return path.relative(root, file).split(path.sep).join('/')
}

function makeHit(patternId, file, detail, classification, context) {
  return { pattern_id: patternId, path: file, detail, classification, redacted_context: context || '' }
}

function scanFile(root, file, hits) {
  const r = rel(root, file)
  const base = path.basename(file)

  // P02: dotenv files
  if (/^\.env(\..+)?$/i.test(base)) {
    hits.push(makeHit('P02', r, 'dotenv file present', 'FAIL', base))
  }

  // P04: secret-bearing extensions
  if (/\.(p12|pfx|jks|keystore)$/i.test(base)) {
    hits.push(makeHit('P04', r, 'secret-bearing certificate/key container extension', 'FAIL', base))
  }
  if (/\.key$/i.test(base)) {
    hits.push(makeHit('P04', r, 'private key file extension', 'FAIL', base))
  }
  if (/\.pem$/i.test(base) && base !== PUBLIC_KEY_BASENAME) {
    hits.push(makeHit('P04', r, 'PEM file (non-public-key name) requires content check', 'REVIEW', base))
  }

  // P07: DPAPI blobs
  if (/\.dpapi$/i.test(base)) {
    hits.push(makeHit('P07', r, 'DPAPI secret blob file', 'FAIL', base))
  }

  // P08: secret store / token / license / session paths
  if (/(^|\/)\.lexvault(\/|$)/.test(r)) {
    hits.push(makeHit('P08', r, '.lexvault path inside artifact', 'FAIL', r))
  }
  if (/(^|\/)secrets\/[^/]+\.dpapi$/i.test(r)) {
    hits.push(makeHit('P07', r, 'secrets/*.dpapi path', 'FAIL', r))
  }
  if (/(^|\/)(token|hub\.token|license\.json|session\.json|token\.txt)$/i.test(r)) {
    hits.push(makeHit('P08', r, `secret/session filename (${base})`, 'FAIL', base))
  }

  // P09: keychain dumps
  if (/\.(keychain-db|keychain)$/i.test(base) || base === 'login.keychain-db' || base === 'login.keychain') {
    hits.push(makeHit('P09', r, 'keychain DB/dump file', 'FAIL', base))
  }

  let buf
  try {
    buf = fs.readFileSync(file)
  } catch (err) {
    hits.push(makeHit('SCAN', r, `unreadable file: ${err.code || err.message}`, 'INCONCLUSIVE', ''))
    return
  }
  if (!isProbablyText(buf)) return
  const text = buf.toString('utf8')

  // P03: private key material
  const pkMatch = text.match(PRIVATE_KEY_RE)
  if (pkMatch) {
    hits.push(makeHit('P03', r, 'private key block', 'FAIL', redactContext(text, pkMatch.index || 0, pkMatch[0].length)))
  }
  // P04 PEM content
  if (/\.pem$/i.test(base) && base !== PUBLIC_KEY_BASENAME) {
    const hasPublic = PUBLIC_KEY_RE.test(text)
    const hasPrivate = PRIVATE_KEY_RE.test(text)
    if (hasPrivate || !hasPublic) {
      hits.push(makeHit('P04', r, hasPrivate ? 'PEM contains private key' : 'PEM is not an explicit public key', 'FAIL', base))
    } else {
      hits.push(makeHit('P04', r, 'public PEM under non-standard name', 'REVIEW', base))
    }
  }
  if (/\.pem$/i.test(base) && base === PUBLIC_KEY_BASENAME) {
    if (PRIVATE_KEY_RE.test(text)) {
      hits.push(makeHit('P03', r, 'public_key.pem contains private key block', 'FAIL', 'public_key.pem'))
    }
  }

  // P10: service-account JSON
  if (/"type"\s*:\s*"service_account"/.test(text) && /"private_key_id"\s*:/.test(text)) {
    const m = text.match(/"type"\s*:\s*"service_account"/)
    hits.push(makeHit('P10', r, 'GCP service-account JSON markers', 'FAIL', redactContext(text, m.index || 0, m[0].length)))
  }

  // P01: secret env names with populated assignment
  const envAssignRe = /(^|[\n\r])\s*(?:export\s+)?([A-Z_][A-Z0-9_]*(?:API_KEY|CLIENT_SECRET|ACCESS_TOKEN|REFRESH_TOKEN|SECRET|PASSWORD)[A-Z0-9_]*)\s*=\s*([^\n\r#]+)/g
  for (const m of text.matchAll(envAssignRe)) {
    const name = m[2]
    const rawVal = m[3].trim()
    if (!isPlaceholder(rawVal)) {
      hits.push(makeHit('P01', r, `env assignment with non-placeholder value (${name})`, 'FAIL', redactContext(text, m.index || 0, Math.min(m[0].length, 60))))
    }
  }
  // JSON-style secret key assignments
  const jsonSecretRe = /"(api[_-]?key|client_secret|access_token|refresh_token|password|secret)"\s*:\s*"([^"\n\r]{1,200})"/gi
  for (const m of text.matchAll(jsonSecretRe)) {
    const name = m[1]
    const val = m[2]
    if (!isPlaceholder(val)) {
      const pid = /access_token|refresh_token/i.test(name) ? 'P05' : /client_secret/i.test(name) ? 'P11' : 'P01'
      hits.push(makeHit(pid, r, `populated secret field (${name})`, 'FAIL', redactContext(text, m.index || 0, Math.min(m[0].length, 60))))
    }
  }

  // P06: Bearer token with non-placeholder
  const bearerRe = /Authorization\s*:\s*Bearer\s+([A-Za-z0-9._\-~=+/]{8,})/g
  for (const m of text.matchAll(bearerRe)) {
    const val = m[1]
    if (!isPlaceholder(val) && val.length >= 16) {
      hits.push(makeHit('P06', r, 'Authorization Bearer with non-placeholder value', 'FAIL', redactContext(text, m.index || 0, Math.min(m[0].length, 50))))
    }
  }

  // P11: source-* credential record with populated secret-looking fields
  if (/"(source-ansvar-client|source-ansvar|source-piste)"/.test(text)) {
    const hasPopulated = /"(client_secret|access_token|refresh_token|api_key|password)"\s*:\s*"([^"\n\r]{8,})"/i.exec(text)
    if (hasPopulated && !isPlaceholder(hasPopulated[2])) {
      const m = text.match(/"(source-ansvar-client|source-ansvar|source-piste)"/)
      hits.push(makeHit('P11', r, 'source-* credential record with populated secret field', 'FAIL', redactContext(text, (m && m.index) || 0, 60)))
    }
  }

  // P12: high-entropy assignment heuristic (secondary / review)
  const assignRe = /(^|[\n\r])\s*([A-Za-z_][A-Za-z0-9_]*(?:secret|token|password|apiKey|client_secret|accessKey)[A-Za-z0-9_]*)\s*[:=]\s*["']?([A-Za-z0-9_\-+/=.]{20,})["']?/g
  for (const m of text.matchAll(assignRe)) {
    const name = m[2]
    const val = m[3]
    if (isPlaceholder(val)) continue
    if (!isHighEntropy(val)) continue
    const already = hits.some((h) => h.path === r && h.detail.includes(name))
    if (already) continue
    hits.push(makeHit('P12', r, `high-entropy value assigned to suspicious key (${name})`, 'REVIEW', redactContext(text, m.index || 0, Math.min(m[0].length, 50))))
  }
}

function scanArtifactDir(rootDir) {
  const resolved = path.resolve(rootDir)
  const report = {
    artifact: resolved,
    scan_time_utc: new Date().toISOString(),
    pattern_set_version: 'v1-2026-12-18',
    result: 'PASS',
    hits: [],
    errors: [],
  }
  let st
  try {
    st = fs.statSync(resolved)
  } catch (err) {
    report.result = 'INVALID RUN'
    report.errors.push(`artifact path missing/unreadable: ${err.code || err.message}`)
    return report
  }
  if (!st.isDirectory()) {
    report.result = 'INVALID RUN'
    report.errors.push('artifact path is not a directory')
    return report
  }
  const entries = walk(resolved)
  for (const entry of entries) {
    if (entry && entry.__error) {
      report.errors.push(`${entry.__path}: ${entry.__error}`)
      report.hits.push(makeHit('SCAN', String(entry.__path), entry.__error, 'INCONCLUSIVE', ''))
      continue
    }
    scanFile(resolved, entry, report.hits)
  }
  const hasInconclusive = report.hits.some((h) => h.classification === 'INCONCLUSIVE') || report.errors.length > 0
  const hasFail = report.hits.some((h) => h.classification === 'FAIL')
  const hasReview = report.hits.some((h) => h.classification === 'REVIEW')
  if (hasInconclusive) report.result = 'INCONCLUSIVE'
  else if (hasFail) report.result = 'FAIL'
  else if (hasReview) report.result = 'REVIEW REQUIRED'
  else report.result = 'PASS'
  return report
}

function exitCodeFor(result) {
  if (result === 'PASS') return 0
  if (result === 'INCONCLUSIVE' || result === 'INVALID RUN') return 2
  return 1
}

function formatSummary(report) {
  const lines = []
  lines.push(`artifact-secret-scan: ${report.result}`)
  lines.push(`artifact: ${report.artifact}`)
  lines.push(`patterns: ${report.pattern_set_version}`)
  lines.push(`hits: ${report.hits.length}`)
  for (const hit of report.hits) {
    lines.push(`- [${hit.classification}] ${hit.pattern_id} ${hit.path}: ${hit.detail}`)
  }
  for (const err of report.errors) lines.push(`- [ERROR] ${err}`)
  return lines.join('\n')
}

if (require.main === module) {
  const args = process.argv.slice(2)
  const json = args.includes('--json')
  const dir = args.find((a) => a !== '--json')
  if (!dir) {
    console.error('Usage: node scripts/scan-artifact-secrets.js <artifact-dir> [--json]')
    process.exit(2)
  }
  const report = scanArtifactDir(dir)
  if (json) console.log(JSON.stringify(report, null, 2))
  else console.log(formatSummary(report))
  process.exit(exitCodeFor(report.result))
}

module.exports = { scanArtifactDir, scanFile, exitCodeFor, formatSummary, redactContext, isPlaceholder, isHighEntropy }
