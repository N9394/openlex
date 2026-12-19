"use strict"
/**
 * `openlex --help` must list every flag the CLI parses itself.
 *
 * The help text is the header comment of bin/openlex.js, and the parser is the
 * global parseArgs arm in the same file. They drifted: --json was accepted by
 * ask and permissions (and documented in the README) but appeared in neither
 * the help nor the command lines, and several other explicitly parsed flags
 * were only visible on one command's line. A flag in the help that the parser
 * does not handle is a lie; a flag the parser handles but the help omits is the
 * gap this test closes.
 *
 * The table below is the explicit parseArgs arm, fixed before the run. Each
 * predicate also fails on an empty parse, so a flag that falls through to the
 * generic `--key value` arm cannot pass by accident.
 *
 *   node --test test/cli_help_flags.test.js
 */
const test = require('node:test')
const assert = require('assert')
const { parseArgs, USAGE } = require('../bin/openlex.js')

/** flag, argv to parse, and the explicit-arm result (generic arm would not produce it) */
const EXPLICIT = [
  ['--json', ['--json'], (a) => a.json === true],
  ['--force', ['--force'], (a) => a.force === true],
  ['--clear', ['--clear'], (a) => a.clear === true],
  ['--local', ['--local'], (a) => a.local === true],
  ['--remove', ['--remove'], (a) => a.remove === true],
  ['--redact', ['--redact'], (a) => a.redact === true],
  ['--privileged', ['--privileged'], (a) => a.privileged === true],
  ['--off', ['--off'], (a) => a.off === true],
  ['--yes', ['--yes'], (a) => a.yes === true],
  ['--ascii', ['--ascii'], (a) => a.ascii === true],
  ['--summary', ['--summary'], (a) => a.summary === true],
  ['--left', ['--left'], (a) => a.left === true],
  ['--verify', ['--verify'], (a) => a.verify === true],
  ['--law', ['--law'], (a) => a.law === true],
  ['--history', ['--history'], (a) => a.history === true],
  ['--no-rate', ['--no-rate'], (a) => a.rate === false],
  ['--no-folder', ['--no-folder'], (a) => a.folder === false],
  ['--no-browser', ['--no-browser'], (a) => a.browser === false],
  ['--allow', ['--allow', 'write_file,web_fetch'], (a) => Array.isArray(a.allow) && a.allow.join(',') === 'write_file,web_fetch'],
  ['--save', ['--save'], (a) => a.save === true],
]

test('the help lists every flag the CLI parses itself', () => {
  const missing = EXPLICIT.filter(([flag]) => !USAGE.includes(flag)).map(([flag]) => flag)
  assert.deepStrictEqual(missing, [], `help is missing: ${missing.join(', ')}`)
})

test('every listed flag has its explicit parseArgs arm', () => {
  for (const [flag, argv, ok] of EXPLICIT) {
    assert.strictEqual(ok({}), false, `${flag}: predicate is true on an empty parse, it proves nothing`)
    assert.ok(ok(parseArgs(argv)), `${flag}: no explicit parseArgs arm (fell through to the generic arm)`)
  }
})

test('a boolean global flag does not swallow the next argument', () => {
  const a = parseArgs(['--json', 'ask', '--matter', 'm_1'])
  assert.strictEqual(a.json, true)
  assert.deepStrictEqual(a._, ['ask'])
  assert.strictEqual(a.matter, 'm_1')
})
