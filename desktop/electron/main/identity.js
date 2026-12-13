'use strict'
/**
 * Renderer-safe identity for the preload bridge.
 *
 * The renderer needs the edition, the account email and the entitlements
 * to draw Settings and pick a language (AuthContext, LicencePanel). It
 * never needs a bearer token: the licence activation token
 * (`lv_live_…`, <userData>/token.txt) is read only by the main process
 * for licence refresh, pack/model downloads and the update feed. Handing
 * it to the renderer would put it one XSS away from exfiltration, so
 * this helper builds the identity by allowlist and reports only whether
 * a token is stored (`hasActivationToken`), never its value.
 *
 * Pure (no Electron), so the allowlist is unit-tested.
 */

/** Build the identity object the renderer may see from a licence payload. */
function rendererIdentity(license, { backendUrl = null, isDev = false, canActivate = false, hasActivationToken = false } = {}) {
  const lic = license && typeof license === 'object' ? license : {}
  const entitlements = Array.isArray(lic.entitlements)
    ? lic.entitlements.map((e) => (typeof e === 'string' ? e : e && e.code)).filter(Boolean)
    : []
  return {
    account_id: lic.account_id ?? null,
    email: lic.email ?? null,
    tier: lic.tier || 'community',
    language_pref: lic.language_pref || 'auto',
    entitlements,
    community: !!lic.community,
    hasActivationToken: !!hasActivationToken,
    // Token activation is offered only when the build has a licence server.
    canActivate: !!canActivate,
    backendUrl: backendUrl || null,
    isDev: !!isDev,
  }
}

module.exports = { rendererIdentity }
