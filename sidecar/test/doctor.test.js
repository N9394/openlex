"use strict"
/**
 * Doctor: local health checks and redacted diagnostics bundle.
 *
 *   node --test test/doctor.test.js
 */

const test = require("node:test")
const assert = require("assert")
const fs = require("fs")
const os = require("os")
const path = require("path")
const { execFileSync } = require("child_process")

function runDoctor(env = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "openlex-doctor-"))
  const data = path.join(home, ".lexvault")
  fs.mkdirSync(data, { recursive: true })
  const out = execFileSync(process.execPath, ["-e", `
    const d = require('./src/doctor.js');
    d.run().then(r => { process.stdout.write(JSON.stringify(r)); }).catch(e => { console.error(e.stack); process.exit(2); });
  `], {
    cwd: path.join(__dirname, ".."),
    env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, LEXVAULT_DATA_DIR: data, OPENLEX_SIDECAR_PORT: "19999", ...env },
    timeout: 15000,
  }).toString()
  return JSON.parse(out)
}

test("doctor returns a structured report with top failure modes and support code", async () => {
  const r = runDoctor()
  assert.equal(typeof r.supportCode, "string")
  assert.equal(r.supportCode.length, 12)
  assert.equal(typeof r.timestamp, "string")
  assert.equal(typeof r.ok, "boolean")
  assert.ok(r.summary && typeof r.summary.total === "number")
  assert.ok(Array.isArray(r.checks))
  assert.ok(Array.isArray(r.topFailures))
  // the 5 named failure modes are present
  const ids = r.topFailures.map(x => x.id)
  for (const need of ["node", "engine", "port", "disk", "provider"]) {
    assert.ok(ids.includes(need), `missing top failure mode: ${need}`)
  }
})

test("doctor catches missing/old Node as a check (current node is ok)", async () => {
  const r = runDoctor()
  const node = r.checks.find(c => c.id === "node")
  assert.ok(node)
  assert.equal(node.ok, true)
  assert.match(node.message, /Node v/)
})

test("doctor catches disk space check and reports a path", async () => {
  const r = runDoctor()
  const disk = r.checks.find(c => c.id === "disk")
  assert.ok(disk)
  assert.equal(typeof disk.message, "string")
  assert.ok(disk.detail && disk.detail.path)
})

test("doctor catches port conflict when port is in use", async () => {
  const net = require("net")
  const srv = net.createServer()
  await new Promise(res => srv.listen(0, "127.0.0.1", res))
  const port = srv.address().port
  try {
    const r = runDoctor({ OPENLEX_SIDECAR_PORT: String(port) })
    const portCheck = r.checks.find(c => c.id === "port")
    assert.ok(portCheck)
    assert.equal(portCheck.detail.inUse, true)
    // engine is not reachable on this random port, so conflict is flagged
    assert.equal(portCheck.ok, false)
    assert.match(portCheck.message, /in use/i)
  } finally {
    await new Promise(res => srv.close(res))
  }
})

test("doctor catches engine not reachable when nothing is running", async () => {
  const r = runDoctor({ OPENLEX_SIDECAR_PORT: "19999" })
  const eng = r.checks.find(c => c.id === "engine_live")
  assert.ok(eng)
  assert.equal(eng.ok, false)
  assert.match(eng.message, /not reachable/i)
})

test("doctor reports provider/key state without secrets", async () => {
  const r = runDoctor()
  const prov = r.checks.find(c => c.id === "provider")
  assert.ok(prov)
  // no secret values in the whole report
  const text = JSON.stringify(r)
  assert.doesNotMatch(text, /sk-[a-zA-Z0-9]{10}/)
  assert.doesNotMatch(text, /Bearer\s+[A-Za-z0-9._-]{10}/)
})

test("doctor bundle is redacted and contains no secrets", async () => {
  const doctor = require("../src/doctor")
  const r = await doctor.run()
  const b = doctor.toBundle(r)
  assert.equal(b.kind, "openlex-diagnostics")
  assert.equal(b.supportCode, r.supportCode)
  assert.match(b.notes, /no API keys/i)
  const text = JSON.stringify(b)
  assert.doesNotMatch(text, /sk-[a-zA-Z0-9]{10}/)
})

test("formatText includes support code and top failure modes", async () => {
  const doctor = require("../src/doctor")
  const r = await doctor.run()
  const t = doctor.formatText(r)
  assert.match(t, /OpenLex doctor/)
  assert.match(t, /Support code:/)
  assert.match(t, /Top failure modes:/)
  assert.match(t, /No secrets/)
})
