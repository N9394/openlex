"use strict"
/**
 * update rollback backup hygiene (N1/14a): the temp backup copy of client
 * code must be removed on a successful update, but retained when the update
 * rolls back (so the restored state is traceable / no silent loss).
 *
 *   node --test test/update_rollback_cleanup.test.js
 */

const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const MOD = path.join(__dirname, '..', 'src', 'update.js')

function run(snippet) {
  const r = spawnSync(process.execPath, ['-e', snippet], {
    env: { ...process.env },
    encoding: 'utf8',
    timeout: 30000,
  })
  if (r.status !== 0) {
    const err = (r.stderr || r.stdout || '').trim()
    throw new Error(`snippet failed (status ${r.status}): ${err}`)
  }
  return (r.stdout || '').trim()
}

function makePayload(archivePath, files) {
  // Build a tar payload (extractZip uses tar -xf; gnu tar on Linux reads tar).
  const script = `
import io, json, sys, tarfile
archive_path, manifest = sys.argv[1], json.loads(sys.argv[2])
with tarfile.open(archive_path, 'w') as t:
    for name, content in manifest.items():
        data = content.encode('utf-8')
        info = tarfile.TarInfo(name)
        info.size = len(data)
        t.addfile(info, io.BytesIO(data))
`
  const r = spawnSync('python3', ['-c', script, archivePath, JSON.stringify(files)], { encoding: 'utf8' })
  if (r.status !== 0) throw new Error(r.stderr || r.stdout)
}

test('successful update removes rollback backup dir', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ol-up-root-'))
  const zip = path.join(root, 'payload.zip')
  try {
    fs.mkdirSync(path.join(root, 'sidecar', 'src'), { recursive: true })
    fs.mkdirSync(path.join(root, 'add-in'), { recursive: true })
    fs.writeFileSync(path.join(root, 'sidecar', 'src', 'hello.txt'), 'old-sidecar')
    fs.writeFileSync(path.join(root, 'add-in', 'hello.txt'), 'old-addin')
    makePayload(zip, {
      'sidecar/src/hello.txt': 'new-sidecar',
      'add-in/hello.txt': 'new-addin',
    })

    const out = run(`
      const fs = require('fs');
      const os = require('os');
      const path = require('path');
      const { applyUpdate } = require(${JSON.stringify(MOD)});
      (async () => {
        const before = fs.readdirSync(os.tmpdir()).filter(n => n.startsWith('openlex-rollback-'));
        const backup = await applyUpdate(${JSON.stringify(zip)}, null, ${JSON.stringify(root)});
        const after = fs.readdirSync(os.tmpdir()).filter(n => n.startsWith('openlex-rollback-'));
        const sidecar = fs.readFileSync(path.join(${JSON.stringify(root)}, 'sidecar', 'src', 'hello.txt'), 'utf8');
        const addin = fs.readFileSync(path.join(${JSON.stringify(root)}, 'add-in', 'hello.txt'), 'utf8');
        // backup dir returned by applyUpdate should be gone (cleaned on success)
        const backupGone = backup === null || !fs.existsSync(backup);
        console.log(JSON.stringify({ backup, backupGone, sidecar, addin, leaked: after.filter(n => !before.includes(n)) }));
      })().catch(e => { console.error(e.stack); process.exit(1); });
    `)
    const got = JSON.parse(out)
    assert.strictEqual(got.sidecar, 'new-sidecar')
    assert.strictEqual(got.addin, 'new-addin')
    assert.strictEqual(got.backupGone, true, 'backup dir must be removed on success')
    assert.deepStrictEqual(got.leaked, [], 'no rollback backup dirs left behind')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('rollback path keeps backup dir and restores original content', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ol-up-root-'))
  const zip = path.join(root, 'payload.zip')
  try {
    fs.mkdirSync(path.join(root, 'sidecar', 'src'), { recursive: true })
    fs.mkdirSync(path.join(root, 'add-in'), { recursive: true })
    fs.writeFileSync(path.join(root, 'sidecar', 'src', 'hello.txt'), 'old-sidecar')
    fs.writeFileSync(path.join(root, 'add-in', 'hello.txt'), 'old-addin')
    makePayload(zip, {
      'sidecar/src/hello.txt': 'new-sidecar',
      'add-in/hello.txt': 'new-addin',
    })

    const out = run(`
      const fs = require('fs');
      const os = require('os');
      const path = require('path');
      const realCp = fs.cpSync.bind(fs);
      let applyCopies = 0;
      const { applyUpdate } = require(${JSON.stringify(MOD)});
      (async () => {
        const before = fs.readdirSync(os.tmpdir()).filter(n => n.startsWith('openlex-rollback-'));
        // Fail the "apply" copy (source is inside the extracted update stage).
        fs.cpSync = (src, dest, opts) => {
          const s = String(src);
          const d = String(dest);
          if (s.includes('openlex-update-') && d.startsWith(${JSON.stringify(root)})) {
            applyCopies++;
            throw new Error('injected apply failure');
          }
          return realCp(src, dest, opts);
        };
        let err = null;
        try {
          await applyUpdate(${JSON.stringify(zip)}, null, ${JSON.stringify(root)});
        } catch (e) {
          err = e.message;
        } finally {
          fs.cpSync = realCp;
        }
        const after = fs.readdirSync(os.tmpdir()).filter(n => n.startsWith('openlex-rollback-'));
        const leaked = after.filter(n => !before.includes(n));
        const sidecar = fs.readFileSync(path.join(${JSON.stringify(root)}, 'sidecar', 'src', 'hello.txt'), 'utf8');
        const addin = fs.readFileSync(path.join(${JSON.stringify(root)}, 'add-in', 'hello.txt'), 'utf8');
        // backup dir should still exist on rollback path
        const backupKept = leaked.length === 1 && fs.existsSync(path.join(os.tmpdir(), leaked[0]));
        console.log(JSON.stringify({ err, sidecar, addin, backupKept, leakedCount: leaked.length }));
        // cleanup the retained backup so the test doesn't leak
        for (const n of leaked) fs.rmSync(path.join(os.tmpdir(), n), { recursive: true, force: true });
      })().catch(e => { console.error(e.stack); process.exit(1); });
    `)
    const got = JSON.parse(out)
    assert.strictEqual(got.err, 'injected apply failure')
    assert.strictEqual(got.sidecar, 'old-sidecar', 'original sidecar restored on rollback')
    assert.strictEqual(got.addin, 'old-addin', 'original add-in restored on rollback')
    assert.strictEqual(got.backupKept, true, 'backup dir must be retained on rollback path')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
