"use strict"
/**
 * One CSV cell escaper for every CSV export writer.
 *
 * Two jobs, in this order:
 *  1. Neutralise spreadsheet formulas. A cell whose text starts with
 *     = + - @ (also after leading whitespace) or with a tab or carriage
 *     return is evaluated as a formula by Excel/LibreOffice on import.
 *     Prefixing one apostrophe makes the cell text; the apostrophe is the
 *     documented spreadsheet text marker and is not shown in the cell.
 *  2. Escape CSV syntax: a quote is doubled and the field is wrapped in
 *     quotes when it contains a comma, quote, CR or LF.
 *
 * It never adds or removes a BOM and never touches row separators: callers
 * that emit UTF-8 BOM + CRLF keep doing exactly that.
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
