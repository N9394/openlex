"use strict"
/**
 * Authorization rules for secret-bearing config writes (census b5fc14a2).
 *
 * The pane-origin check is a browser boundary, not authentication: a local
 * process can send the same Origin and Sec-Fetch-Site headers. These helpers
 * decide which writes must present the hub token anyway, and when a change to
 * the default policy is a loosening that only the pane may make.
 */
const policy = require('./policy')

function modeRank(rule) {
  const i = policy.MODES.indexOf((rule && rule.mode) || 'local-only')
  return i < 0 ? 0 : i
}

/** Is `after` a less restrictive default policy than `before`? */
function isLoosening(before, after) {
  const b = modeRank(before)
  const a = modeRank(after)
  if (a > b) return true
  if (a < b) return false
  // Same mode: allowing more providers or dropping region limits also loosens.
  const providers = (r) => new Set(((r && r.providers) || []).map(String))
  const beforeProviders = providers(before)
  if ([...providers(after)].some((p) => !beforeProviders.has(p))) return true
  const regions = (r) => ((r && r.regions) || []).length
  return regions(after) < regions(before)
}

/**
 * A saved login token may be written from the pane only while none exists
 * (the first-run paste in the setup card); replacing one needs the hub token.
 */
function tokenWriteNeedsHubAuth(hasToken, isPane) {
  return hasToken || !isPane
}

module.exports = { isLoosening, tokenWriteNeedsHubAuth }
