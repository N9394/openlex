"use strict"
/**
 * The win32 matrix: every platform branch that can be reached on this Linux
 * host is driven with an injected platform (and path.win32 where separators
 * matter). Branches that need a real Windows process or COM object are named
 * in the task's result note instead - they cannot be reached here.
 */

const fs = require("fs")
const os = require("os")
const path = require("path")
const test = require("node:test")
const assert = require("node:assert/strict")

test("workspace.defaultBase: win32 uses USERPROFILE with backslashes, linux uses home", () => {
  const ws = require("../src/workspace")
  assert.equal(ws.defaultBase("win32", { USERPROFILE: "C:\\Users\\anna" }, "C:\\Users\\anna"), "C:\\Users\\anna\\LexVault")
  assert.equal(ws.defaultBase("win32", {}, "C:\\Users\\anna"), "C:\\Users\\public\\LexVault")
  assert.equal(ws.defaultBase("linux", {}, "/home/anna"), path.join("/home/anna", "LexVault"))
})

test("folder.within: win32 compares names without case but keeps the folder boundary", () => {
  const { within } = require("../src/folder")
  assert.equal(within("C:\\Cases\\A\\file.docx", "C:\\cases", "win32"), true)
  assert.equal(within("C:\\Cases2\\file.docx", "C:\\cases", "win32"), false) // not a sibling by prefix
  assert.equal(within("C:\\cases", "C:\\cases", "win32"), true)
  assert.equal(within("/home/a/Cases/x", "/home/a/cases", "linux"), false) // Linux is case-sensitive
  const saved = process.env.OPENLEX_CASE_SENSITIVE
  process.env.OPENLEX_CASE_SENSITIVE = "1"
  try { assert.equal(within("C:\\Cases\\A", "C:\\cases", "win32"), false) } finally {
    if (saved === undefined) delete process.env.OPENLEX_CASE_SENSITIVE; else process.env.OPENLEX_CASE_SENSITIVE = saved
  }
})

test("folder.systemDirs: win32 lists the OS roots and never treats them as working folders", () => {
  const { systemDirs } = require("../src/folder")
  const win = systemDirs("win32")
  for (const d of ["C:\\Windows", "C:\\Program Files", "C:\\ProgramData"]) assert.ok(win.some((x) => x.toLowerCase() === d.toLowerCase()), d)
  assert.ok(systemDirs("darwin").includes("/System"))
  assert.ok(systemDirs("linux").includes("/usr"))
  assert.ok(!systemDirs("linux").includes("/System"))
})

test("ocr.backendName: win32 is the Windows OCR, darwin Vision, linux tesseract only when present", () => {
  const { backendName } = require("../src/ocr")
  assert.equal(backendName("win32", {}, () => false), "windows")
  assert.equal(backendName("darwin", {}, () => false), "vision")
  assert.equal(backendName("linux", {}, () => true), "tesseract")
  assert.equal(backendName("linux", {}, () => false), null)
  assert.equal(backendName("win32", { OPENLEX_OCR: "0" }, () => true), null)
})

test("update.platformKey: win32 is the 'win' plugin manifest", () => {
  const { platformKey } = require("../src/update")
  assert.equal(platformKey("win32"), "win")
  assert.equal(platformKey("darwin"), "mac")
  assert.equal(platformKey("linux"), "linux")
})

test("qdrant.binaryNames: win32 x64 gets the .exe names, darwin arm64 does not", () => {
  const { binaryNames } = require("../src/qdrant")
  assert.deepEqual(binaryNames("win32", "x64"), { platform: "win32", arch: "x64", ext: ".exe", versioned: "qdrant-win32-x64.exe", plain: "qdrant.exe" })
  assert.equal(binaryNames("darwin", "arm64").versioned, "qdrant-darwin-arm64")
  assert.equal(binaryNames("linux", "x64").plain, "qdrant")
})

test("runtime.serverExe: win32 loads llama-server.exe", () => {
  const { serverExe } = require("../src/runtime")
  assert.equal(serverExe("win32"), "llama-server.exe")
  assert.equal(serverExe("linux"), "llama-server")
})

test("local_models.which: win32 tries .exe/.cmd and skips the POSIX exec bit", () => {
  const lm = require("../src/local_models")
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lexvault-win32-"))
  const env = { OPENLEX_BIN_DIRS: dir }
  try {
    fs.writeFileSync(path.join(dir, "probe.cmd"), "echo probe")
    assert.equal(lm.which("probe", "win32", env), path.join(dir, "probe.cmd"))
    assert.equal(lm.which("probe", "linux", env), null) // no plain 'probe', and .cmd is not tried
    fs.writeFileSync(path.join(dir, "probe"), "#!/bin/sh\n")
    // Windows reports readable files as executable (X_OK), so the POSIX
    // "not executable yet" branch is not observable on a real win32 host.
    if (process.platform !== 'win32') {
      assert.equal(lm.which("probe", "linux", env), null) // not executable yet
    }
    fs.chmodSync(path.join(dir, "probe"), 0o755)
    assert.equal(lm.which("probe", "linux", env), path.join(dir, "probe"))
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
