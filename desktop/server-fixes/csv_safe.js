"use strict"
/**
 * CSV cell escaper for the legacy desktop server (staged over
 * dist/services/csv_safe.js by stage-legacy-server.js).
 *
 * This is the same function as sidecar/src/csv.js. The two packages ship as
 * separate trees (resources/server vs the sidecar), so they cannot require
 * one file at runtime; sidecar/test/csv_safe_parity.test.js fails if the
 * copies drift.
 *
 * Neutralise a leading = + - @ (also after whitespace), tab or CR with one
 * apostrophe, then double quotes and quote the field when it contains a
 * comma, quote, CR or LF. No BOM or row-ending changes.
 *
 * @param {unknown} value
 * @returns {string}
 */
const NEEDS_QUOTE = /[",\r\n]/
const FORMULA_START = /^\s*[=+\-@\t\r]/

function csvSafe(value) {
  let t = String(value ?? '')
  if (FORMULA_START.test(t)) t = `'${t}`
  if (NEEDS_QUOTE.test(t)) t = `"${t.replace(/"/g, '""')}"`
  return t
}

module.exports = { csvSafe }
