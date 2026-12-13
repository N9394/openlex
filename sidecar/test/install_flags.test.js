"use strict"
/**
 * Install script flags: offline, silent, custom dir, idempotent, fail-closed.
 *
 *   node --test test/install_flags.test.js
 */

const test = require("node:test")
const assert = require("assert")
const fs = require("fs")
const os = require("os")
const path = require("path")
const { execFileSync } = require("child_process")

const ROOT = path.join(__dirname, "..", "..")
const TARBALL = path.join(ROOT, "dist", "openlex-0.3.4.tar.gz")
const SHASUM = TARBALL + ".sha256"

function haveTarball() { return fs.existsSync(TARBALL) && fs.existsSync(SHASUM) }

function mkReleaseDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openlex-rel-"))
  fs.copyFileSync(TARBALL, path.join(dir, path.basename(TARBALL)))
  fs.copyFileSync(SHASUM, path.join(dir, path.basename(SHASUM)))
  // also SHA256SUMS (installer accepts either)
  fs.copyFileSync(SHASUM, path.join(dir, "SHA256SUMS"))
  return dir
}

test("install.sh --offline installs to custom dir (idempotent, no PATH change)", { skip: !haveTarball() && "tarball not built" }, () => {
  const rel = mkReleaseDir()
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "openlex-home-"))
  const prefix = path.join(home, ".openlex")
  const bin = path.join(home, "bin")
  // Locally built tarball: no Sigstore bundle exists for it, so the test
  // uses the installer's documented loud opt-out (main, post-0.2.2
  // hardening). Real releases must still verify origin.
  const env = { ...process.env, HOME: home, OPENLEX_HOME: prefix, OPENLEX_BIN_DIR: bin, OPENLEX_ALLOW_UNVERIFIED: "1" }
  const run = (args) => execFileSync("bash", [path.join(ROOT, "scripts/install.sh"), ...args], { env, encoding: "utf8", timeout: 60000 })
  const out1 = run(["--offline", rel, "--version", "0.3.4", "--dir", prefix, "--bin-dir", bin, "--no-modify-path", "--silent"])
  // silent => no stdout
  assert.equal(out1.trim(), "")
  assert.ok(fs.existsSync(path.join(bin, "openlex")))
  assert.ok(fs.existsSync(path.join(prefix, "current", "sidecar", "bin", "openlex.js")))

  // idempotent: second run succeeds
  const out2 = run(["--offline", rel, "--version", "0.3.4", "--dir", prefix, "--bin-dir", bin, "--no-modify-path", "--silent"])
  assert.equal(out2.trim(), "")

  // installed binary runs
  const ver = execFileSync(process.execPath, [path.join(prefix, "current", "sidecar", "bin", "openlex.js"), "help"], {
    env: { ...env, LEXVAULT_DATA_DIR: path.join(home, "data") }, encoding: "utf8", timeout: 15000
  })
  assert.match(ver.toLowerCase(), /openlex/)
})

test("install.sh fails closed on checksum mismatch (offline)", { skip: !haveTarball() && "tarball not built" }, () => {
  const rel = mkReleaseDir()
  // corrupt the tarball
  fs.appendFileSync(path.join(rel, "openlex-0.3.4.tar.gz"), "corrupt")
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "openlex-home-"))
  assert.throws(() => execFileSync("bash", [path.join(ROOT, "scripts/install.sh"), "--offline", rel, "--version", "0.3.4", "--dir", path.join(home, ".openlex"), "--bin-dir", path.join(home, "bin"), "--silent"], {
    env: { ...process.env, HOME: home }, encoding: "utf8", timeout: 60000
  }), /checksum mismatch|not installing/)
})

test("install.sh fails closed when checksum file is missing (offline)", { skip: !haveTarball() && "tarball not built" }, () => {
  const rel = fs.mkdtempSync(path.join(os.tmpdir(), "openlex-rel-"))
  fs.copyFileSync(TARBALL, path.join(rel, path.basename(TARBALL)))
  // no sha256, no SHA256SUMS
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "openlex-home-"))
  assert.throws(() => execFileSync("bash", [path.join(ROOT, "scripts/install.sh"), "--offline", rel, "--version", "0.3.4", "--dir", path.join(home, ".openlex"), "--bin-dir", path.join(home, "bin"), "--silent"], {
    env: { ...process.env, HOME: home }, encoding: "utf8", timeout: 60000
  }), /checksum not found|not installing|fail-closed/)
})

test("install.sh --help shows new flags", () => {
  const out = execFileSync("bash", [path.join(ROOT, "scripts/install.sh"), "--help"], { encoding: "utf8", timeout: 10000 })
  assert.match(out, /--dir/)
  assert.match(out, /--silent/)
  assert.match(out, /--proxy/)
  assert.match(out, /--offline/)
})
