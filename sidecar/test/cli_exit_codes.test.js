"use strict"
/**
 * The CLI exit-code contract (docs/CLI_EXIT_CODES.md): 0 success, 1 failure,
 * 2 usage. Cron monitors and install scripts branch on these, so each row is
 * spawned for real - a wrong 0 on a failure makes a monitor silent.
 */

const { spawnSync } = require("node:child_process")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const test = require("node:test")
const assert = require("node:assert/strict")

const CLI = path.join(__dirname, "..", "bin", "openlex.js")
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "lexvault-exit-codes-"))

function run(args) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    cwd: DIR,
    timeout: 30000,
    env: { ...process.env, LEXVAULT_DATA_DIR: DIR, OPENLEX_DATA_DIR: DIR, LEXVAULT_INSTANCE: "exit-codes-test" },
  })
}

const ROWS = [
  { why: "help is a success", args: ["help"], exit: 0 },
  { why: "--help is a success", args: ["--help"], exit: 0 },
  { why: "no arguments and no terminal prints the usage", args: [], exit: 0 },
  { why: "an unknown command is a usage error", args: ["frobnicate"], exit: 2 },
  { why: "key without a provider is a usage error", args: ["key"], exit: 2 },
  { why: "use without a provider is a usage error", args: ["use"], exit: 2 },
  { why: "matters show without an id is a usage error", args: ["matters", "show"], exit: 2 },
  { why: "translate without --to is a usage error", args: ["translate", "doc.txt"], exit: 2 },
  { why: "ask without a question is a usage error", args: ["ask"], exit: 2 },
  { why: "a command that cannot reach the engine is a failure", args: ["matters", "list"], exit: 1 },
]

for (const row of ROWS) {
  test(`openlex ${row.args.join(" ") || "(nothing)"} exits ${row.exit}: ${row.why}`, () => {
    const r = run(row.args)
    assert.equal(r.status, row.exit, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`)
  })
}
