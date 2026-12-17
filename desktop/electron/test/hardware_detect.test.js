'use strict'
// Direct unit tests for desktop/electron/main/hardware-detect.js.
//
// The module runs at every App boot (main.js boot step 1): it probes GPU
// and RAM, picks a platform tier + local model + context window from
// hardware-tiers.json, honours hardware.override.json, caches its result
// in hardware.json for a week, and the sidecar supervisor hard-fails boot
// without that file (supervisor.js:889 in the real tree). It had no
// direct tests (liveness scan c2ca51e8a4ed: wired but true-zero).
//
// Seams stubbed (all restored):
// - child_process: the module destructures { spawnSync } at load, so the
//   fake is seeded into require.cache BEFORE a fresh require of the
//   module, then the cache entry is restored (the module keeps its
//   destructured references to the delegating fake below).
// - os.totalmem / os.cpus and process.platform / process.arch: patched
//   per test (singleton lookups at call time).
// - fs: NOT stubbed — detect() takes explicit paths, so real temp-dir
//   JSON fixtures (tiers registry / hardware / override) exercise the
//   real read/write behaviour, including the hardware.json write.
// - process.env.SystemRoot / ProgramFiles: saved/restored (win32
//   nvidia-smi fallback candidate paths).

const { test, before, after, beforeEach } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const MODULE_PATH = require.resolve('../main/hardware-detect')

// ---------- child_process fake (delegating, reconfigurable) ----------

let spawnImpl = () => ({ error: new Error('spawn ENOENT') })
const spawnCalls = []
const fakeChildProcess = {
  spawnSync: (file, args, opts) => { spawnCalls.push([file, args, opts]); return spawnImpl(file, args, opts) },
  execFileSync: () => { throw new Error('execFileSync not expected in hardware-detect') },
}
let MOD
let savedChildProcessEntry
let savedModuleEntry

const ok = (stdout) => ({ stdout, stderr: '', status: 0 })
const fail = (msg = 'spawn ENOENT') => ({ error: new Error(msg) })

// ---------- platform / os stubs ----------

const ORIG = { platform: process.platform, arch: process.arch, totalmem: os.totalmem, cpus: os.cpus }
let savedEnv = {}

function setPlatform(platform, arch) {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
  if (arch !== undefined) Object.defineProperty(process, 'arch', { value: arch, configurable: true })
}

function setRamAndCores(ramGB, cores = 8) {
  os.totalmem = () => ramGB * 1024 * 1024 * 1024
  os.cpus = () => Array.from({ length: cores }, () => ({}))
}

before(() => {
  savedChildProcessEntry = require.cache['child_process']
  savedModuleEntry = require.cache[MODULE_PATH]
  require.cache['child_process'] = { id: 'child_process', filename: 'child_process', loaded: true, exports: fakeChildProcess }
  delete require.cache[MODULE_PATH]
  MOD = require(MODULE_PATH)
  // Module now holds destructured refs to the fake; restore real entries.
  if (savedChildProcessEntry) require.cache['child_process'] = savedChildProcessEntry
  else delete require.cache['child_process']
  savedEnv = { SystemRoot: process.env.SystemRoot, ProgramFiles: process.env.ProgramFiles }
})

after(() => {
  setPlatform(ORIG.platform, ORIG.arch)
  os.totalmem = ORIG.totalmem
  os.cpus = ORIG.cpus
  if (savedModuleEntry) require.cache[MODULE_PATH] = savedModuleEntry
  else delete require.cache[MODULE_PATH]
  for (const k of ['SystemRoot', 'ProgramFiles']) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
})

beforeEach(() => {
  spawnCalls.length = 0
  spawnImpl = () => fail()
  setPlatform('linux', 'x64')
  setRamAndCores(16, 8)
})

// ---------- fixtures ----------

function makeRegistry(mutate) {
  const registry = {
    schema_version: 1,
    tiers: {
      apple: { model: 'm-apple', threads_pct: 0.5, cache_type_k: 'iq4_nl', cache_type_v: 'q4_0' },
      windows: { model: 'm-win', threads_pct: 0.75, cache_type_k: 'q4_0', cache_type_v: 'q4_0' },
      linux: { model: 'm-linux', threads_pct: 0.75, cache_type_k: 'q4_0', cache_type_v: 'q4_0' },
    },
    models: {
      'm-apple': { filename: 'm-apple.gguf', sha256: 'aa'.repeat(32), size_bytes: 111 },
      'm-win': { filename: 'm-win.gguf', sha256: 'bb'.repeat(32), size_bytes: 222 },
      'm-linux': { filename: 'm-linux.gguf', sha256: 'cc'.repeat(32), size_bytes: 333 },
    },
  }
  if (mutate) mutate(registry)
  return registry
}

function detectPaths(t, registry) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-detect-test-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const paths = {
    root,
    hardwareJson: path.join(root, 'hardware.json'),
    overrideJson: path.join(root, 'hardware.override.json'),
    tiersJson: path.join(root, 'hardware-tiers.json'),
  }
  fs.writeFileSync(paths.tiersJson, JSON.stringify(registry || makeRegistry()))
  return paths
}

function psScript(args) {
  const b64 = args[args.indexOf('-EncodedCommand') + 1]
  return Buffer.from(b64, 'base64').toString('utf16le')
}

// ---------- pickTier (exported) ----------

test('pickTier: platform only — darwin apple, win32 windows, everything else linux', () => {
  setPlatform('darwin', 'arm64')
  assert.equal(MOD.pickTier({ gpu: { type: 'metal' } }), 'apple')
  assert.equal(MOD.pickTier({ gpu: null }), 'apple')
  setPlatform('win32', 'x64')
  assert.equal(MOD.pickTier({ gpu: { type: 'cuda' } }), 'windows')
  assert.equal(MOD.pickTier({ gpu: null }), 'windows')
  setPlatform('linux', 'x64')
  assert.equal(MOD.pickTier({ gpu: { type: 'amd-vulkan' } }), 'linux')
  setPlatform('freebsd', 'x64')
  assert.equal(MOD.pickTier({ gpu: null }), 'linux')
})

// ---------- ctxFromRam via detect (not exported; pinned at RAM boundaries) ----------

test('ctx from RAM: <16GB 16384, 16-31GB 32768, >=32GB 65536 (detect slow path)', (t) => {
  const cases = [[8, 16384], [15, 16384], [16, 32768], [31, 32768], [32, 65536], [64, 65536]]
  for (const [ramGB, expected] of cases) {
    setRamAndCores(ramGB, 4)
    const paths = detectPaths(t)
    const result = MOD.detect(paths)
    assert.equal(result.ctx, expected, `${ramGB}GB`)
    assert.equal(result.detected.totalRamGB, ramGB)
    assert.equal(result.detected.cores, 4)
  }
})

test('explicit tier ctx beats RAM-derived ctx', (t) => {
  setRamAndCores(64, 8)
  const registry = makeRegistry((r) => { r.tiers.linux.ctx = 8192 })
  const paths = detectPaths(t, registry)
  assert.equal(MOD.detect(paths).ctx, 8192)
})

// ---------- detectGpu: NVIDIA path ----------

test('detectGpu win32: nvidia-smi success — cuda, largest VRAM wins, argv/timeout pinned', () => {
  setPlatform('win32', 'x64')
  spawnImpl = () => ok('NVIDIA GeForce GTX 1660 SUPER, 6144\nNVIDIA GeForce RTX 4070, 12282\n')
  const gpu = MOD.detectGpu()
  assert.deepEqual(gpu, { type: 'cuda', name: 'NVIDIA GeForce RTX 4070', vramGB: 12 })
  assert.equal(spawnCalls.length, 1)
  assert.equal(spawnCalls[0][0], 'nvidia-smi')
  assert.deepEqual(spawnCalls[0][1], ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits'])
  assert.equal(spawnCalls[0][2].timeout, 3000)
  assert.equal(spawnCalls[0][2].killSignal, 'SIGKILL')
  assert.equal(spawnCalls[0][2].encoding, 'utf8')
})

test('detectGpu win32: PATH miss and exit-1 fall through to System32 fallback candidate', () => {
  setPlatform('win32', 'x64')
  process.env.SystemRoot = 'C:\\Windows'
  process.env.ProgramFiles = 'C:\\Program Files'
  let n = 0
  spawnImpl = () => {
    n++
    if (n === 1) return fail('spawn nvidia-smi ENOENT')
    if (n === 2) return { stdout: '', stderr: 'not installed', status: 1 }
    return ok('NVIDIA GeForce RTX 4060, 8188\n')
  }
  const gpu = MOD.detectGpu()
  assert.deepEqual(gpu, { type: 'cuda', name: 'NVIDIA GeForce RTX 4060', vramGB: 8 })
  assert.deepEqual(spawnCalls.map((c) => c[0]), [
    'nvidia-smi',
    path.join('C:\\Windows', 'System32', 'nvidia-smi.exe'),
    path.join('C:\\Program Files', 'NVIDIA Corporation', 'NVSMI', 'nvidia-smi.exe'),
  ])
})

test('detectGpu darwin arm64: metal after nvidia-smi miss', () => {
  setPlatform('darwin', 'arm64')
  assert.deepEqual(MOD.detectGpu(), { type: 'metal', name: 'Apple Silicon GPU' })
})

test('detectGpu darwin x64: no probes apply, returns null', () => {
  setPlatform('darwin', 'x64')
  assert.equal(MOD.detectGpu(), null)
  assert.deepEqual(spawnCalls.map((c) => c[0]), ['nvidia-smi'])
})

// ---------- detectGpu: Windows PowerShell sources ----------

test('detectGpu win32 CIM: single-object JSON wrapped, AMD scores amd-vulkan, -EncodedCommand pinned', () => {
  setPlatform('win32', 'x64')
  let seenPsArgs = null
  spawnImpl = (file, args) => {
    if (file === 'powershell.exe') {
      seenPsArgs = args
      return ok(JSON.stringify({ Name: 'AMD Radeon RX 6600', AdapterRAM: 8589934592, DriverVersion: '31.0', PNPDeviceID: 'PCI\\VEN_1002' }))
    }
    return fail()
  }
  const gpu = MOD.detectGpu()
  // Asserted outside the fake: an assert throwing inside spawnImpl would
  // be swallowed by detectGpu's try/catch as a probe failure.
  assert.match(psScript(seenPsArgs), /Get-CimInstance Win32_VideoController/)
  assert.deepEqual(seenPsArgs.slice(0, 7), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-OutputFormat', 'Text', '-EncodedCommand'])
  assert.equal(seenPsArgs.length, 8)
  assert.equal(gpu.type, 'amd-vulkan')
  assert.equal(gpu.name, 'AMD Radeon RX 6600')
  assert.equal(gpu.vramGB, 8)
  assert.equal(gpu.via, 'powershell-cim')
  assert.equal(gpu.driverVersion, '31.0')
})

test('detectGpu win32 CIM: virtual adapters filtered, vendor score beats VRAM (nvidia over intel)', () => {
  setPlatform('win32', 'x64')
  spawnImpl = (file) => {
    if (file === 'powershell.exe') {
      return ok(JSON.stringify([
        { Name: 'Intel UHD Graphics 630', AdapterRAM: 17179869184, DriverVersion: '', PNPDeviceID: '' },
        { Name: 'Microsoft Basic Display Adapter', AdapterRAM: 0, DriverVersion: '', PNPDeviceID: '' },
        { Name: 'NVIDIA GeForce GTX 1660', AdapterRAM: 6442450944, DriverVersion: '', PNPDeviceID: '' },
      ]))
    }
    return fail()
  }
  const gpu = MOD.detectGpu()
  assert.equal(gpu.type, 'cuda')
  assert.equal(gpu.name, 'NVIDIA GeForce GTX 1660')
  assert.deepEqual(gpu.allCandidates.map((g) => g.name), ['NVIDIA GeForce GTX 1660', 'Intel UHD Graphics 630'])
})

test('detectGpu win32: all three PS sources fail — unknown GPU with per-source diag errors', () => {
  setPlatform('win32', 'x64')
  const gpu = MOD.detectGpu()
  assert.equal(gpu.type, 'unknown')
  assert.equal(gpu.name, 'no GPU detected')
  assert.equal(gpu.vramGB, 0)
  assert.deepEqual(gpu.allCandidates, [])
  assert.equal(gpu.diag.errors.length, 3)
  assert.match(gpu.diag.errors[0], /^powershell-cim: /)
  assert.match(gpu.diag.errors[1], /^pnp: /)
  assert.match(gpu.diag.errors[2], /^registry: /)
  const psCalls = spawnCalls.filter((c) => c[0] === 'powershell.exe')
  assert.equal(psCalls.length, 3)
  assert.equal(psCalls[0][2].timeout, 8000)
  assert.match(psScript(psCalls[1][1]), /Get-PnpDevice/)
  assert.match(psScript(psCalls[2][1]), /Get-ChildItem 'HKLM:/)
})

// ---------- detectGpu: Linux lspci ----------

test('detectGpu linux: lspci AMD VGA line → amd-vulkan', () => {
  setPlatform('linux', 'x64')
  // Real `lspci -mm` format: one tab-separated line per device, vendor on
  // the same line as the VGA class (the module tests vendor within lines
  // already filtered to VGA/3D).
  spawnImpl = (file) => (file === 'lspci'
    ? ok('03:00.0\tVGA compatible controller\tAdvanced Micro Devices, Inc. [AMD/ATI]\tNavi 44\n')
    : fail())
  assert.deepEqual(MOD.detectGpu(), { type: 'amd-vulkan', name: 'AMD GPU (lspci)', vramGB: 0 })
  const lspciCall = spawnCalls.find((c) => c[0] === 'lspci')
  assert.deepEqual(lspciCall[1], ['-mm'])
  assert.equal(lspciCall[2].timeout, 2000)
})

test('detectGpu linux: lspci Intel VGA line → intel-vulkan', () => {
  setPlatform('linux', 'x64')
  spawnImpl = (file) => (file === 'lspci'
    ? ok('00:02.0\tVGA compatible controller\tIntel Corporation\tUHD Graphics 630\n')
    : fail())
  assert.deepEqual(MOD.detectGpu(), { type: 'intel-vulkan', name: 'Intel GPU (lspci)', vramGB: 0 })
})

test('detectGpu linux: lspci present but no VGA/3D lines → null; lspci missing → null', () => {
  setPlatform('linux', 'x64')
  spawnImpl = (file) => (file === 'lspci' ? ok('Slot: 00:1f.2\nClass: SATA controller\n') : fail())
  assert.equal(MOD.detectGpu(), null)
  spawnImpl = () => fail()
  assert.equal(MOD.detectGpu(), null)
})

// ---------- detect: override fast path ----------

test('detect override: known tier wins, no probing, hardware.json written, gpu marked override', (t) => {
  const registry = makeRegistry((r) => {
    r.tiers.cpu = { model: 'm-linux', threads_pct: 0.5, cache_type_k: 'q4_0', cache_type_v: 'q4_0' }
  })
  const paths = detectPaths(t, registry)
  fs.writeFileSync(paths.overrideJson, JSON.stringify({ tier: 'cpu' }))
  const result = MOD.detect(paths)
  assert.equal(result.tier, 'cpu')
  assert.equal(result.detected.gpu.type, 'override')
  assert.equal(result.detected.gpu.name, 'forced cpu tier')
  assert.equal(result.detected.overriddenFrom, 'detect-skipped')
  assert.deepEqual(result.detected.platform, process.platform)
  assert.equal(spawnCalls.length, 0)
  assert.deepEqual(JSON.parse(fs.readFileSync(paths.hardwareJson, 'utf8')), result)
})

test('detect override: tier absent from registry falls through to probing (shipped registry has no cpu tier)', (t) => {
  const paths = detectPaths(t) // fixture registry: apple/windows/linux only, like the real one
  fs.writeFileSync(paths.overrideJson, JSON.stringify({ tier: 'cpu' }))
  const result = MOD.detect(paths)
  assert.equal(result.tier, 'linux')
  assert.ok(spawnCalls.length > 0)
})

test('detect override: malformed override JSON is ignored, probing proceeds', (t) => {
  const paths = detectPaths(t)
  fs.writeFileSync(paths.overrideJson, '{not json')
  const result = MOD.detect(paths)
  assert.equal(result.tier, 'linux')
  assert.ok(spawnCalls.length > 0)
})

// ---------- detect: cache fast path ----------

function writeCache(paths, overrides = {}) {
  const cached = {
    tier: 'linux',
    model: 'm-linux',
    model_filename: 'm-linux.gguf',
    model_sha256: 'cc'.repeat(32),
    model_size_bytes: 333,
    ctx: 32768,
    n_gpu_layers: 0,
    threads_pct: 0.75,
    cache_type_k: 'q4_0',
    cache_type_v: 'q4_0',
    detected: {
      platform: 'linux', arch: 'x64', totalRamGB: 16, cores: 8, gpu: null,
      detectedAt: new Date(Date.now() - 3600_000).toISOString(),
    },
    ...overrides,
  }
  fs.writeFileSync(paths.hardwareJson, JSON.stringify(cached))
  return cached
}

test('detect cache: fresh (<1wk) hardware.json returned verbatim, zero probes', (t) => {
  const paths = detectPaths(t)
  const cached = writeCache(paths)
  const result = MOD.detect(paths)
  assert.deepEqual(result, cached)
  assert.equal(spawnCalls.length, 0)
})

test('detect cache: stale (>=1wk) hardware.json is re-probed and rewritten', (t) => {
  const paths = detectPaths(t)
  writeCache(paths, {
    detected: {
      platform: 'linux', arch: 'x64', totalRamGB: 16, cores: 8, gpu: null,
      detectedAt: new Date(Date.now() - 8 * 24 * 3600_000).toISOString(),
    },
  })
  const result = MOD.detect(paths)
  assert.ok(spawnCalls.length > 0)
  const rewritten = JSON.parse(fs.readFileSync(paths.hardwareJson, 'utf8'))
  assert.equal(rewritten.detectedAt, undefined) // top level has no such field; detected does
  assert.match(rewritten.detected.detectedAt, /^\d{4}-\d{2}-\d{2}T/)
  assert.equal(result.tier, 'linux')
})

test('detect cache: future detectedAt (negative age) is not trusted, re-probes', (t) => {
  const paths = detectPaths(t)
  writeCache(paths, {
    detected: {
      platform: 'linux', arch: 'x64', totalRamGB: 16, cores: 8, gpu: null,
      detectedAt: new Date(Date.now() + 3600_000).toISOString(),
    },
  })
  MOD.detect(paths)
  assert.ok(spawnCalls.length > 0)
})

test('detect cache: malformed hardware.json is ignored, re-probes and overwrites', (t) => {
  const paths = detectPaths(t)
  fs.writeFileSync(paths.hardwareJson, '{bad json')
  const result = MOD.detect(paths)
  assert.equal(result.tier, 'linux')
  assert.ok(spawnCalls.length > 0)
  assert.equal(JSON.parse(fs.readFileSync(paths.hardwareJson, 'utf8')).tier, 'linux')
})

test('detect cache: cached tier missing from registry is not trusted, re-probes', (t) => {
  const paths = detectPaths(t)
  writeCache(paths, { tier: 'beos' })
  const result = MOD.detect(paths)
  assert.equal(result.tier, 'linux')
  assert.ok(spawnCalls.length > 0)
})

// ---------- detect: slow path wiring (gpu layers, registry errors) ----------

test('n_gpu_layers: tier default wins; else 999 for real GPU types, 0 for null/unknown', (t) => {
  // Tier-pinned value wins even with no GPU.
  let registry = makeRegistry((r) => { r.tiers.linux.n_gpu_layers = 42 })
  let paths = detectPaths(t, registry)
  assert.equal(MOD.detect(paths).n_gpu_layers, 42)

  // No tier value + AMD lspci GPU → 999.
  spawnImpl = (file) => (file === 'lspci'
    ? ok('03:00.0\tVGA compatible controller\tAdvanced Micro Devices, Inc. [AMD/ATI]\tNavi 44\n')
    : fail())
  paths = detectPaths(t)
  assert.equal(MOD.detect(paths).n_gpu_layers, 999)

  // No tier value + no GPU → 0.
  spawnImpl = () => fail()
  paths = detectPaths(t)
  assert.equal(MOD.detect(paths).n_gpu_layers, 0)
})

test('detect: missing tiers registry file throws ENOENT', (t) => {
  const paths = detectPaths(t)
  fs.unlinkSync(paths.tiersJson)
  assert.throws(() => MOD.detect(paths), /ENOENT/)
})

test('detect: platform tier missing from registry throws "tier <t> not in registry"', (t) => {
  const registry = makeRegistry((r) => { delete r.tiers.linux })
  const paths = detectPaths(t, registry)
  assert.throws(() => MOD.detect(paths), /tier linux not in registry/)
})

test('detect: tier model missing from registry.models throws', (t) => {
  const registry = makeRegistry((r) => { delete r.models['m-linux'] })
  const paths = detectPaths(t, registry)
  assert.throws(() => MOD.detect(paths), /model m-linux referenced by tier linux but missing in registry\.models/)
})

test('detect slow path: hardware.json content deep-equals the returned result', (t) => {
  setPlatform('linux', 'x64')
  setRamAndCores(16, 8)
  const paths = detectPaths(t)
  const result = MOD.detect(paths)
  assert.deepEqual(JSON.parse(fs.readFileSync(paths.hardwareJson, 'utf8')), result)
  assert.equal(result.model_filename, 'm-linux.gguf')
  assert.equal(result.model_sha256, 'cc'.repeat(32))
  assert.equal(result.model_size_bytes, 333)
  assert.match(result.detected.detectedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
})
