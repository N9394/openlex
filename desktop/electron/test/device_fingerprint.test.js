/**
 * Device fingerprint / label — the licence-binding identity of a machine.
 *
 * device-fingerprint.js hashes `platform|arch|cpu|machineId` (sha256, first
 * 32 hex chars) where machineId comes from the OS (registry MachineGuid on
 * Windows, IOPlatformUUID on macOS, /etc/machine-id on Linux, else the
 * literal 'no-machine-id'). deviceLabel() is the human-readable
 * "hostname (Platform arch)" shown on the Manage devices page.
 *
 * These tests pin that format with golden hashes: any change to the parts
 * order, separator, fallbacks, or the 32-char slice breaks a literal here
 * before it silently unbinds (or rebinds) a customer's licence.
 *
 * The module reads process.platform/process.arch, os.cpus/os.hostname,
 * child_process.execFileSync (bound at load time) and fs.readFileSync, so
 * the stubs below inject through those seams and restore everything after.
 *
 *   node --test desktop/electron/test/device_fingerprint.test.js
 */
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const cp = require('child_process')

const FP_PATH = require.resolve('../main/device-fingerprint')

const ORIG = {
  platform: process.platform,
  arch: process.arch,
  cpus: os.cpus,
  hostname: os.hostname,
  readFileSync: fs.readFileSync,
}

function setProp(name, value) {
  Object.defineProperty(process, name, { value, configurable: true, enumerable: true, writable: false })
}

// The module destructures execFileSync at load time, so the stub must be in
// the child_process cache entry while device-fingerprint.js loads.
function loadWithExec(execImpl) {
  const cpPath = require.resolve('child_process')
  const origEntry = require.cache[cpPath]
  const calls = []
  require.cache[cpPath] = {
    exports: {
      ...cp,
      execFileSync: (...args) => {
        calls.push(args)
        return execImpl(...args)
      },
    },
  }
  delete require.cache[FP_PATH]
  try {
    return { mod: require(FP_PATH), calls }
  } finally {
    if (origEntry) require.cache[cpPath] = origEntry
    else delete require.cache[cpPath]
    delete require.cache[FP_PATH]
  }
}

// Run fn(mod) with platform/arch/os/fs stubbed, restoring everything after.
// stubs: { platform, arch, cpuModel (null => no cpus), hostname,
//          exec (execFileSync impl), files: { '/etc/machine-id': string|'throw', ... } }
function runWith(stubs, fn) {
  const execImpl = stubs.exec || (() => { throw new Error('execFileSync not stubbed') })
  const { mod, calls } = loadWithExec(execImpl)
  setProp('platform', stubs.platform)
  setProp('arch', stubs.arch)
  os.cpus = () => (stubs.cpuModel ? [{ model: stubs.cpuModel }] : [])
  if (stubs.hostname !== undefined) os.hostname = () => stubs.hostname
  if (stubs.files) {
    fs.readFileSync = (p, ...rest) => {
      if (Object.prototype.hasOwnProperty.call(stubs.files, String(p))) {
        const v = stubs.files[String(p)]
        if (v === 'throw') { const e = new Error(`ENOENT: ${p}`); e.code = 'ENOENT'; throw e }
        return v
      }
      return ORIG.readFileSync(p, ...rest)
    }
  }
  try {
    return fn(mod, calls)
  } finally {
    setProp('platform', ORIG.platform)
    setProp('arch', ORIG.arch)
    os.cpus = ORIG.cpus
    os.hostname = ORIG.hostname
    fs.readFileSync = ORIG.readFileSync
  }
}

const REG_OUT = '\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography\r\n'
  + '    MachineGuid    REG_SZ    12345678-1234-1234-1234-1234567890ab\r\n'
const CPU = 'StubCPU 9000'

// ── fingerprint: golden hashes per platform ────────────────────────────────

test('win32: MachineGuid from reg query pins the fingerprint', () => {
  runWith({
    platform: 'win32', arch: 'x64', cpuModel: CPU,
    exec: () => REG_OUT,
  }, (mod, calls) => {
    assert.strictEqual(mod.deviceFingerprint(), 'c6342b24bf714435cb1bdc4e196a0919')
    assert.strictEqual(calls.length, 1)
    assert.strictEqual(calls[0][0], 'reg')
    assert.deepStrictEqual(calls[0][1], ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'])
    assert.strictEqual(calls[0][2].timeout, 5000)
    assert.strictEqual(calls[0][2].encoding, 'utf8')
  })
})

test('win32: GUID case is preserved (uppercase hashes differently)', () => {
  runWith({
    platform: 'win32', arch: 'x64', cpuModel: CPU,
    exec: () => REG_OUT.replace('1234567890ab', '1234567890AB'),
  }, (mod) => {
    assert.strictEqual(mod.deviceFingerprint(), 'cd86271c5480d07f947b818810bd1293')
  })
})

test('win32: reg failure or unparseable output falls back to no-machine-id', () => {
  for (const exec of [
    () => { throw new Error('reg not found') },
    () => 'some unrelated registry output\r\n',
  ]) {
    runWith({ platform: 'win32', arch: 'x64', cpuModel: CPU, exec }, (mod) => {
      assert.strictEqual(mod.deviceFingerprint(), '4a3fdc39c055d36274eaffd8e57f3aaa')
    })
  }
})

test('darwin: IOPlatformUUID from ioreg pins the fingerprint', () => {
  runWith({
    platform: 'darwin', arch: 'arm64', cpuModel: 'Apple M1 Pro',
    exec: () => '    "IOPlatformUUID" = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE"\n',
  }, (mod, calls) => {
    assert.strictEqual(mod.deviceFingerprint(), '1914b0e3fc358b96bb7381591a420296')
    assert.strictEqual(calls.length, 1)
    assert.strictEqual(calls[0][0], 'ioreg')
    assert.deepStrictEqual(calls[0][1], ['-rd1', '-c', 'IOPlatformExpertDevice'])
  })
})

test('darwin: ioreg failure falls back to no-machine-id', () => {
  runWith({
    platform: 'darwin', arch: 'arm64', cpuModel: 'Apple M1 Pro',
    exec: () => { throw new Error('ioreg not found') },
  }, (mod) => {
    assert.strictEqual(mod.deviceFingerprint(), '6d56bc3c1ab3548d08d3e434fa16127d')
  })
})

test('darwin: no CPU model falls back to unknown-cpu', () => {
  runWith({
    platform: 'darwin', arch: 'arm64', cpuModel: null,
    exec: () => '"IOPlatformUUID" = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE"',
  }, (mod) => {
    assert.strictEqual(mod.deviceFingerprint(), 'd0947213a7f427ab4fbc06d0b435cf34')
  })
})

test('linux: /etc/machine-id pins the fingerprint (trimmed)', () => {
  runWith({
    platform: 'linux', arch: 'x64', cpuModel: CPU,
    files: { '/etc/machine-id': '0123456789abcdef0123456789abcdef\n' },
  }, (mod) => {
    assert.strictEqual(mod.deviceFingerprint(), '3ac95c099f3cb14e7bb94103d253a2de')
  })
})

test('linux: missing /etc/machine-id falls back to /var/lib/dbus/machine-id', () => {
  runWith({
    platform: 'linux', arch: 'x64', cpuModel: CPU,
    files: {
      '/etc/machine-id': 'throw',
      '/var/lib/dbus/machine-id': '0123456789abcdef0123456789abcdef',
    },
  }, (mod) => {
    assert.strictEqual(mod.deviceFingerprint(), '3ac95c099f3cb14e7bb94103d253a2de')
  })
})

test('linux: no machine-id anywhere falls back to no-machine-id', () => {
  runWith({
    platform: 'linux', arch: 'x64', cpuModel: CPU,
    files: { '/etc/machine-id': 'throw', '/var/lib/dbus/machine-id': 'throw' },
  }, (mod) => {
    assert.strictEqual(mod.deviceFingerprint(), '34759b5af3a30d4cff6ecd177d9a8920')
  })
})

test('linux: an empty /etc/machine-id reads as no-machine-id (dbus not consulted)', () => {
  runWith({
    platform: 'linux', arch: 'x64', cpuModel: CPU,
    files: {
      '/etc/machine-id': '   \n',
      '/var/lib/dbus/machine-id': '0123456789abcdef0123456789abcdef',
    },
  }, (mod) => {
    assert.strictEqual(mod.deviceFingerprint(), '34759b5af3a30d4cff6ecd177d9a8920')
  })
})

test('linux: no CPU model falls back to unknown-cpu', () => {
  runWith({
    platform: 'linux', arch: 'x64', cpuModel: null,
    files: { '/etc/machine-id': '0123456789abcdef0123456789abcdef' },
  }, (mod) => {
    assert.strictEqual(mod.deviceFingerprint(), '2bfc219cef39de7224ad65b7dda85803')
  })
})

test('other platforms: no OS probe, no-machine-id fallback', () => {
  runWith({
    platform: 'freebsd', arch: 'x64', cpuModel: CPU,
    exec: () => { throw new Error('must not be called') },
  }, (mod, calls) => {
    assert.strictEqual(mod.deviceFingerprint(), 'd8f6ab010792eadd3aa00e496f3cf439')
    assert.strictEqual(calls.length, 0)
  })
})

test('fingerprint shape: 32 lowercase hex chars, stable, machine-id sensitive', () => {
  const opts = {
    platform: 'linux', arch: 'x64', cpuModel: CPU,
    files: { '/etc/machine-id': 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
  }
  runWith(opts, (mod) => {
    const fp = mod.deviceFingerprint()
    assert.match(fp, /^[0-9a-f]{32}$/)
    assert.strictEqual(mod.deviceFingerprint(), fp, 'same inputs, same fingerprint')
  })
  runWith({ ...opts, files: { '/etc/machine-id': 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' } }, (mod) => {
    assert.notStrictEqual(mod.deviceFingerprint(), runWith(opts, (m) => m.deviceFingerprint()))
  })
})

// ── label formatting ───────────────────────────────────────────────────────

test('label: hostname + friendly platform + arch', () => {
  const cases = [
    [{ platform: 'win32', arch: 'x64', hostname: 'DESKTOP-ABC' }, 'DESKTOP-ABC (Windows x64)'],
    [{ platform: 'darwin', arch: 'arm64', hostname: 'MacBook' }, 'MacBook (macOS arm64)'],
    [{ platform: 'linux', arch: 'x64', hostname: 'server1' }, 'server1 (Linux x64)'],
  ]
  for (const [stubs, expected] of cases) {
    runWith({ cpuModel: CPU, ...stubs }, (mod) => {
      assert.strictEqual(mod.deviceLabel(), expected)
    })
  }
})

test('label: unknown platforms read as Linux; empty hostname reads as unknown', () => {
  runWith({ platform: 'freebsd', arch: 'x64', cpuModel: CPU, hostname: 'bsdbox' }, (mod) => {
    assert.strictEqual(mod.deviceLabel(), 'bsdbox (Linux x64)')
  })
  runWith({ platform: 'linux', arch: 'x64', cpuModel: CPU, hostname: '' }, (mod) => {
    assert.strictEqual(mod.deviceLabel(), 'unknown (Linux x64)')
  })
})
