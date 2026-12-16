"use strict"
// Spawned by test/store_lock.test.js: one of N concurrent writers against one
// DATA_DIR, using the shipped store modules. argv: DATA store idx ops start extra
const path = require('path')

process.env.LEXVAULT_DATA_DIR = process.argv[2]
process.umask(0o022)
const store = process.argv[3]
const idx = Number(process.argv[4])
const ops = Number(process.argv[5])
const start = Number(process.argv[6])
const extra = process.argv[7] || ''

const SRC = path.join(__dirname, '..', '..', 'src')
const matters = require(path.join(SRC, 'matters.js'))
const lists = require(path.join(SRC, 'lists.js'))
const monitors = require(path.join(SRC, 'monitors.js'))

setTimeout(() => {
  try {
    if (store === 'alerts') {
      monitors.markRead(JSON.parse(extra))
    } else {
      for (let j = 0; j < ops; j++) {
        if (store === 'matters') matters.create({ title: `c${idx}-${j}` })
        else if (store === 'lists') lists.addItem(extra, { text: `c${idx}-${j}` })
        else if (store === 'monitors') monitors.create({ title: `c${idx}-${j}`, source: { type: 'page', url: `https://example.com/${idx}/${j}` } })
      }
    }
  } catch (e) {
    console.error(e)
    process.exit(1)
  }
}, Math.max(0, start - Date.now()))
