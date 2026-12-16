"use strict"
/**
 * Reading a configuration file from disk, bounded. Config files are small; a
 * huge one is a mistake or an attack, and reading + parsing it on the one
 * event loop would freeze every other request. Callers report the error.
 */

const fs = require('fs')

// Generous for real configs (rules, prompts, agents, provider overrides),
// small enough to parse in milliseconds.
const MAX_CONFIG_BYTES = 5 * 1024 * 1024

/**
 * The file's text; throws with code EFBIG when it is over MAX_CONFIG_BYTES.
 * @param {string} file
 * @returns {string}
 */
function readConfigText(file) {
  const st = fs.statSync(file)
  if (st.size > MAX_CONFIG_BYTES) {
    const err = new Error(`too large (${st.size} bytes, limit ${MAX_CONFIG_BYTES})`)
    err.code = 'EFBIG'
    throw err
  }
  return fs.readFileSync(file, 'utf8')
}

module.exports = { MAX_CONFIG_BYTES, readConfigText }
