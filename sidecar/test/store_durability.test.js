"use strict"
/**
 * Store durability: a torn write (half the JSON) must never read as an empty
 * store and then be overwritten by the next save. Each store either surfaces
 * the damage or refuses the write; the damaged bytes stay on disk.
 *
 * scripts/store-durability-probe.cjs is the replayable table; these are the
 * gates for the stores fixed in this pass.
 */

const fs = require("fs")
const os = require("os")
const path = require("path")

// Must be set before the first require of config.js (it reads DATA_DIR once).
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lexvault-durability-"))
process.env.LEXVAULT_DATA_DIR = DATA

const test = require("node:test")
const assert = require("node:assert/strict")

const file = (rel) => path.join(DATA, rel)
const torn = (rel) => {
  const raw = fs.readFileSync(file(rel), "utf8")
  fs.writeFileSync(file(rel), raw.slice(0, Math.max(1, Math.floor(raw.length / 2))))
  return fs.readFileSync(file(rel), "utf8")
}

test("matters: a torn matters.json is not overwritten by the next create", () => {
  const matters = require("../src/matters")
  matters.create({ title: "KEEP-ME" })
  const damaged = torn("matters.json")
  assert.deepEqual(matters.list(), []) // readers keep the fallback
  assert.throws(() => matters.create({ title: "LOST" }), /matters\.json cannot be read/)
  assert.equal(fs.readFileSync(file("matters.json"), "utf8"), damaged)
})

test("record: a torn record.json is reported and not overwritten by setSettings", () => {
  const record = require("../src/record")
  record.setSettings({ keepMonths: 6 })
  const damaged = torn("record.json")
  assert.ok(record.settings().unreadable)
  assert.throws(() => record.setSettings({ keepMonths: 3 }), /record\.json cannot be read/)
  assert.equal(fs.readFileSync(file("record.json"), "utf8"), damaged)
})

test("monitors: a torn monitors.json is not overwritten by the next create", () => {
  const monitors = require("../src/monitors")
  monitors.create({ title: "KEEP-ME", source: { type: "eurlex", query: "probe" } })
  const damaged = torn("monitors.json")
  assert.deepEqual(monitors.list(), [])
  assert.throws(() => monitors.create({ title: "LOST", source: { type: "eurlex", query: "probe2" } }), /monitors\.json cannot be read/)
  assert.equal(fs.readFileSync(file("monitors.json"), "utf8"), damaged)
})

test("library: a torn library.json is not overwritten by the next addFolder", () => {
  const library = require("../src/library")
  library.addFolder(DATA)
  const damaged = torn("library.json")
  assert.deepEqual(library.status().folders, [])
  assert.throws(() => library.addFolder(os.tmpdir()), /library\.json cannot be read/)
  assert.equal(fs.readFileSync(file("library.json"), "utf8"), damaged)
})

test("clauses: a torn clauses.json is not overwritten by the next index update", () => {
  const clauses = require("../src/clauses")
  clauses.updateFile("a.txt", "The liability of the parties is limited. ".repeat(4))
  const damaged = torn("clauses.json")
  clauses._reset()
  assert.equal(clauses.overview().files, 0)
  assert.throws(() => clauses.updateFile("b.txt", "The term is renewed. ".repeat(5)), /clauses\.json cannot be read/)
  assert.equal(fs.readFileSync(file("clauses.json"), "utf8"), damaged)
})

test("analyses: a torn stored analysis gives a plain coded error, not a raw parse error", () => {
  const analysis = require("../src/analysis")
  const id = "an_0123456789abcdef"
  fs.mkdirSync(file("analyses"), { recursive: true })
  fs.writeFileSync(file(`analyses/${id}.json`), JSON.stringify({ id, risks: [], clauses: [] }))
  assert.equal(analysis.get(id).id, id)
  torn(`analyses/${id}.json`)
  assert.throws(() => analysis.get(id), (err) => /unreadable/.test(err.message) && !(err instanceof SyntaxError))
})
