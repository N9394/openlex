"use strict"
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const path = require('path')

test('SSE error sinks do not emit raw err.message', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8')
  // no direct err.message in SSE error events
  assert.ok(!/sendSse\(res,\s*\{\s*type:\s*'error',\s*message:\s*err\.message\s*\}\)/.test(src))
  assert.ok(!/out\(\{\s*type:\s*'error',\s*message:\s*err\.message\s*\}\)/.test(src))
  // no template leaking err.message into error SSE event
  const bad = src.match(/type:\s*'error'[^}]*\$\{err\.message\}/g)
  assert.deepStrictEqual(bad, null, `raw err.message in SSE error template: ${bad}`)
  assert.ok(src.includes('function safeSseErrorMessage'))
})

test('safeSseErrorMessage redacts path/canary/argv', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8')
  const m = src.match(/function safeSseErrorMessage[\s\S]*?\n\}\n/)
  assert.ok(m, 'helper present')
  // eslint-disable-next-line no-eval
  const fn = eval('(' + m[0].replace('function safeSseErrorMessage', 'function') + ')')
  const canary = 'CANARY200_ABS_PATH'
  const msg = fn(new Error(`ENOENT: no such file or directory, open '/tmp/${canary}/attachments/att_0000000000000001'`))
  assert.strictEqual(msg, 'not found')
  assert.ok(!msg.includes(canary))
  const msg2 = fn(new Error(`Command failed: /usr/bin/tesseract /tmp/${canary}.png --flag SECRET`))
  assert.ok(!msg2.includes(canary))
  assert.ok(!msg2.includes('tesseract'))
  assert.ok(!msg2.includes('/tmp/'))
})
