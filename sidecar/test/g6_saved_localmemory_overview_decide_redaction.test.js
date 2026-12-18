"use strict"
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const path = require('path')

const targets = [
  { name: 'saved.js', file: path.join(__dirname, '..', 'src', 'saved.js') },
  { name: 'local_memory.js', file: path.join(__dirname, '..', 'src', 'local_memory.js') },
  { name: 'overview.js', file: path.join(__dirname, '..', 'src', 'overview.js') },
  { name: 'decide.js', file: path.join(__dirname, '..', 'src', 'decide.js') },
].map((t) => ({ ...t, src: fs.readFileSync(t.file, 'utf8') }));

test('G6 slice C: no raw err.message leaks in saved/local_memory/overview/decide (control-flow checks allowed)', () => {
  const leaks = []
  for (const t of targets) {
    t.src.split('\n').forEach((line, i) => {
      if (!line.includes('err.message')) return
      // allow control-flow-only check when the same line's output is redacted
      if (line.includes('/unknown matter/.test(err.message)') && line.includes('safeErrMessage(err)')) return
      leaks.push(`${t.name}:${i + 1}: ${line.trim()}`)
    })
  }
  assert.deepStrictEqual(leaks, [], 'raw err.message leaks found:\n' + leaks.join('\n'))
})

test('G6 slice C: patched surfaces use safeErrMessage', () => {
  for (const t of targets) {
    assert.match(t.src, /safeErrMessage\(err\)/, `${t.name} missing safeErrMessage(err)`)
    assert.match(t.src, /require\(['"]\.\/providers\/common['"]\)/, `${t.name} missing common import`)
  }
  const decide = targets.find(t => t.name === 'decide.js').src
  assert.match(decide, /error: safeErrMessage\(err\)/, 'decide audit error must be redacted')
  const overview = targets.find(t => t.name === 'overview.js').src
  assert.match(overview, /r\.summaryError = safeErrMessage\(err\)/)
  assert.match(overview, /json: \{ error: safeErrMessage\(err\) \}/)
})
