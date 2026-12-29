"use strict"
/**
 * Hook execution hardening: argv-only spawn (no shell), minimal env, and
 * fail-closed defaults for content-bearing events.
 *
 *   node --test test/hook_hardening.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-hook-hardening-'))
process.env.LEXVAULT_DATA_DIR = DATA
process.env.OPENLEX_HOOK_SECRET = 'must-not-leak'
process.env.LEXVAULT_LLM_URL = 'http://127.0.0.1:1'

const hooks = require('../src/hooks')
const node = process.execPath
const setHooks = (h) => fs.writeFileSync(path.join(DATA, 'openlex.json'), JSON.stringify({ hooks: h }))

test.before(() => {
  require('../src/workspace').setBase(path.join(DATA, 'workspace'))
})
test.after(() => fs.rmSync(DATA, { recursive: true, force: true }))

test('unquoted shell metacharacters are refused, never executed', async () => {
  const marker = path.join(DATA, 'pwned')
  setHooks({ before_tool: [{ type: 'command', command: `"${node}" -e "process.exit(0)" ; touch "${marker}"` }] })
  const r = await hooks.run('before_tool', { tool: 'x' })
  assert.strictEqual(r.decision, 'deny', 'a refused command is a hook error and before_tool fails closed')
  assert.ok(!fs.existsSync(marker), 'the second command must not run')
})

test('command substitution and pipes are refused too', async () => {
  const marker = path.join(DATA, 'pwned2')
  for (const cmd of [`"${node}" -e "$(touch ${marker})"`, `"${node}" -e "process.exit(0)" | touch ${marker}`]) {
    setHooks({ before_tool: [{ type: 'command', command: cmd }] })
    const r = await hooks.run('before_tool', { tool: 'x' })
    assert.strictEqual(r.decision, 'deny', cmd)
    assert.ok(!fs.existsSync(marker), `must not run: ${cmd}`)
  }
})

test('quoted metacharacters stay literal arguments', async () => {
  const marker = path.join(DATA, 'ok')
  setHooks({ before_tool: [{ type: 'command', command: `"${node}" -e "require('fs').writeFileSync(process.argv[1], 'ok')" "${marker}"` }] })
  const r = await hooks.run('before_tool', { tool: 'x' })
  assert.strictEqual(r.decision, 'allow')
  assert.strictEqual(fs.readFileSync(marker, 'utf8'), 'ok')
})

test('array command form runs without a shell', async () => {
  setHooks({ before_tool: [{ type: 'command', command: [node, '-e', 'process.exit(0)'] }] })
  assert.strictEqual((await hooks.run('before_tool', { tool: 'x' })).decision, 'allow')
})

test('hook child gets an allowlisted environment, not process.env', async () => {
  const out = path.join(DATA, 'env.json')
  setHooks({ before_tool: [{ type: 'command', command: `"${node}" -e "require('fs').writeFileSync(process.argv[1], JSON.stringify(process.env))" "${out}"` }] })
  await hooks.run('before_tool', { tool: 'x' })
  const env = JSON.parse(fs.readFileSync(out, 'utf8'))
  assert.strictEqual(env.OPENLEX_HOOK_SECRET, undefined, 'a secret env var must not reach the hook')
  assert.strictEqual(env.LEXVAULT_LLM_URL, undefined, 'a provider URL must not reach the hook')
  assert.strictEqual(env.OPENLEX_HOOK_EVENT, 'before_tool')
  assert.ok(env.PATH, 'PATH is needed to find the program')
})

test('content-bearing events fail closed on hook error; observe-only events keep allow', async () => {
  setHooks({
    before_tool: [{ type: 'command', command: `"${node}" -e "process.exit(1)"` }],
    after_tool: [{ type: 'command', command: `"${node}" -e "process.exit(1)"` }],
  })
  assert.strictEqual((await hooks.run('before_tool', { tool: 'x' })).decision, 'deny')
  assert.strictEqual((await hooks.run('after_tool', { tool: 'x' })).decision, 'allow')
})

test('an explicit onError overrides the default in both directions', async () => {
  setHooks({
    before_tool: [{ type: 'command', command: `"${node}" -e "process.exit(1)"`, onError: 'allow' }],
    after_tool: [{ type: 'command', command: `"${node}" -e "process.exit(1)"`, onError: 'deny' }],
  })
  assert.strictEqual((await hooks.run('before_tool', { tool: 'x' })).decision, 'allow')
  assert.strictEqual((await hooks.run('after_tool', { tool: 'x' })).decision, 'deny')
})

test('validate reports a command that would need a shell', () => {
  const problems = hooks.validate({ before_tool: [{ type: 'command', command: 'rm -rf x ; echo done' }] })
  assert.strictEqual(problems.length, 1, problems.join('; '))
  assert.match(problems[0], /metacharacter/)
})
