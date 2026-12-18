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

// Excel/LibreOffice evaluate a cell that starts with one of these; a leading
// tab or CR is stripped before evaluation, so it counts too (CSV injection).
const FORMULA_START = /^[=+\-@\t\r]/

/** Neutralise one spreadsheet cell's text; the caller still quotes it. */
function csvCellText(v) {
  const t = String(v ?? '')
  return FORMULA_START.test(t) ? `'${t}` : t
}

/** One line for an iCalendar property: no CR/LF can start a new property. */
function icsOneLine(v) {
  return String(v ?? '').replace(/[\r\n]+/g, ' ')
}

module.exports = { csvCellText, icsOneLine }
