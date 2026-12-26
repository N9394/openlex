"use strict"
/**
 * One rule for untrusted text that leaves OpenLex in a machine-readable
 * file: a spreadsheet cell Excel would run as a formula gets a leading
 * apostrophe, and a calendar field can never carry a line break.
 *
 * The original text stays readable (Excel shows it without the apostrophe);
 * nothing is dropped silently. Quoting stays with each writer, because the
 * formats quote differently.
 */

// Excel/LibreOffice evaluate a cell that starts with one of these (also after
// leading whitespace); a leading tab or CR is stripped before evaluation, so
// it counts too (CSV injection).
const FORMULA_START = /^\s*[=+\-@\t\r]/
const NEEDS_QUOTE = /[",\r\n]/

/** Neutralise one spreadsheet cell's text; the caller still quotes it. */
function csvCellText(v) {
  const t = String(v ?? '')
  return FORMULA_START.test(t) ? `'${t}` : t
}

/**
 * Neutralise and CSV-quote one cell (one function for writers that want both).
 * Never adds/removes a BOM and never touches row separators.
 */
function csvSafe(value) {
  let t = String(value ?? '')
  if (FORMULA_START.test(t)) t = `'${t}`
  if (NEEDS_QUOTE.test(t)) t = `"${t.replace(/"/g, '""')}"`
  return t
}

/** One line for an iCalendar property: no CR/LF can start a new property. */
function icsOneLine(v) {
  return String(v ?? '').replace(/[\r\n]+/g, ' ')
}

module.exports = { csvCellText, csvSafe, icsOneLine }
