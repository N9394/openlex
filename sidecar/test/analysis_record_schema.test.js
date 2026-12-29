"use strict"
/**
 * The stored analysis is the product's central record; it is validated at the
 * registry boundary. A malformed record must give one coded plain error that
 * names the field - never a TypeError in an export or a chat card later - and
 * an old record without a version must still open.
 */

const fs = require("fs")
const os = require("os")
const path = require("path")

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lexvault-analysis-schema-"))
process.env.LEXVAULT_DATA_DIR = DATA

const test = require("node:test")
const assert = require("node:assert/strict")
const analysis = require("../src/analysis")

const ID = "an_0123456789abcdef"
const FILE = path.join(DATA, "analyses", `${ID}.json`)
const valid = (over = {}) => ({
  version: 2,
  kind: "analysis",
  id: ID,
  createdAt: "2026-12-18T00:00:00.000Z",
  matterId: null,
  document: { name: "contract.docx", chars: 10, pages: 1 },
  summary: "probe",
  keyTerms: [],
  deadlines: [],
  obligations: [],
  risks: [{ title: "a risk", level: "high", quote: "q" }],
  clauses: [],
  glossary: [],
  overall: { score: 30, level: "high", explanation: "x" },
  readability: { grade: "easy" },
  stats: { high: 1, medium: 0, low: 0 },
  files: { md: "/tmp/probe.md" },
  ...over,
})

const coded = (re) => (err) => err.code === "BAD_ANALYSIS" && re.test(err.message)

test("a valid record round-trips through register and get", () => {
  fs.rmSync(FILE, { force: true })
  analysis.register(valid())
  const got = analysis.get(ID)
  assert.equal(got.id, ID)
  assert.equal(got.version, 2)
  assert.equal(got.risks.length, 1)
})

test("a malformed record is refused with a coded error naming the field, and never stored", () => {
  fs.rmSync(FILE, { force: true })
  assert.throws(() => analysis.register(valid({ risks: "not a list" })), coded(/risks must be a list/))
  assert.throws(() => analysis.register(valid({ clauses: [null] })), coded(/clauses\[0\] must be an object/))
  assert.throws(() => analysis.register(valid({ stats: [] })), coded(/stats must be an object/))
  assert.throws(() => analysis.register(valid({ version: 0 })), coded(/version/))
  assert.throws(() => analysis.register(valid({ id: "not-an-id" })), coded(/id/))
  assert.equal(fs.existsSync(FILE), false)
})

test("a v2 record on disk with a missing field is a coded error on get", () => {
  const { risks, ...noRisks } = valid()
  fs.mkdirSync(path.dirname(FILE), { recursive: true })
  fs.writeFileSync(FILE, JSON.stringify(noRisks))
  assert.throws(() => analysis.get(ID), coded(/risks is missing/))
})

test("an old record without a version opens as v1", () => {
  fs.writeFileSync(FILE, JSON.stringify({ id: ID, summary: "old", risks: [{ title: "old risk" }] }))
  const got = analysis.get(ID)
  assert.equal(got.version, 1)
  assert.deepEqual(got.keyTerms, [])
  assert.deepEqual(got.clauses, [])
  assert.equal(got.risks[0].title, "old risk")
})

test("a torn file is a coded plain error, not a raw parse error", () => {
  fs.writeFileSync(FILE, JSON.stringify(valid()).slice(0, 40))
  assert.throws(() => analysis.get(ID), (err) => err.code === "BAD_ANALYSIS" && !(err instanceof SyntaxError))
})

test("an oversized record file is refused before parsing", () => {
  fs.writeFileSync(FILE, "")
  fs.truncateSync(FILE, 64 * 1024 * 1024 + 1)
  assert.throws(() => analysis.get(ID), coded(/larger than/))
  fs.rmSync(FILE, { force: true })
})
