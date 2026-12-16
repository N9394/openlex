'use strict'

const JURISDICTION_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,15}$/
const PACK_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/

function asOptionalString(value, name) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') throw new Error(`${name} must be a string`)
  return value
}

function validateTestRetrievalOpts(opts = {}) {
  if (opts === null || typeof opts !== 'object' || Array.isArray(opts)) {
    throw new Error('testRetrieval options must be an object')
  }
  const rawJurisdiction = asOptionalString(opts.jurisdiction, 'jurisdiction')
  const rawQuery = asOptionalString(opts.query, 'query')

  const jurisdiction = (rawJurisdiction ?? 'AT').trim()
  if (!jurisdiction) throw new Error('jurisdiction must not be empty')
  if (jurisdiction.length > 16 || !JURISDICTION_RE.test(jurisdiction)) {
    throw new Error('jurisdiction must be a short code (letters/numbers/_/-)')
  }

  const query = (rawQuery ?? 'Verjährung').trim()
  if (!query) throw new Error('query must not be empty')
  if (query.length > 500) throw new Error('query is too long (max 500 characters)')

  return { jurisdiction, query }
}

function normalizePackCodes(license) {
  const entitlements = Array.isArray(license?.entitlements) ? license.entitlements : []
  return new Set(
    entitlements
      .filter((e) => e && e.type === 'jurisdiction' && typeof e.code === 'string')
      .map((e) => e.code.trim())
      .filter(Boolean),
  )
}

function validateDownloadPackCode(code, license) {
  if (typeof code !== 'string') throw new Error('pack code must be a string')
  const normalized = code.trim()
  if (!normalized) throw new Error('pack code must not be empty')
  if (normalized.length > 32 || !PACK_CODE_RE.test(normalized)) {
    throw new Error('pack code has an invalid format')
  }
  const allowed = normalizePackCodes(license)
  if (allowed.size > 0 && !allowed.has(normalized)) {
    throw new Error(`pack code is not available: ${normalized}`)
  }
  return normalized
}

module.exports = { validateTestRetrievalOpts, validateDownloadPackCode }
