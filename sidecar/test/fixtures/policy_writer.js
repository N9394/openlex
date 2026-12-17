"use strict"
// Spawned by policy concurrency test: sets distinct matter rules via real policy.setRule.
const path = require('path')

process.env.LEXVAULT_DATA_DIR = process.argv[2]
const worker = Number(process.argv[3])
const ops = Number(process.argv[4])
const start = Number(process.argv[5])

const SRC = path.join(__dirname, '..', '..', 'src')
const policy = require(path.join(SRC, 'policy.js'))

setTimeout(() => {
  try {
    for (let j = 0; j < ops; j++) {
      const id = `m_w${worker}_${j}`
      policy.setRule(id, { mode: 'local-only' })
    }
    process.exit(0)
  } catch (e) {
    console.error(e)
    process.exit(1)
  }
}, Math.max(0, start - Date.now()))
