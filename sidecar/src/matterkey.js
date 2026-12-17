'use strict'
/**
 * The one matter-folder key derivation (MF1). Pure and dependency-free so
 * the sidecar, the TUI and tests share it.
 *
 * The key is derived from the matter id only: a rename cannot move the
 * folder (P7), and two matters whose labels sanitise equal get different
 * keys (P4). It is injective: normal `m_<hex>` ids pass through unchanged,
 * everything else is escaped with a prefix-free `_<hex>_` scheme, so two
 * different ids can never produce the same key.
 */

const SAFE = /^[A-Za-z0-9-]$/
const NORMAL_ID = /^m_[0-9a-f]{6,}$/

/** Injective, filesystem-safe folder key for a matter id (stable across renames). */
function matterKey(matterId) {
  const id = String(matterId ?? '').trim()
  if (!id) return 'default'
  if (NORMAL_ID.test(id)) return id
  let out = 'k_'
  for (const ch of id) out += SAFE.test(ch) ? ch : `_${ch.codePointAt(0).toString(16)}_`
  return out
}

module.exports = { matterKey }
