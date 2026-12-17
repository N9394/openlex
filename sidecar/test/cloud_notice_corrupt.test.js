"use strict"
const test = require('node:test')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openlex-cloudnotice-'))
process.env.LEXVAULT_DATA_DIR = DATA

const cn = require('../src/cloud_notice')

const ACK = path.join(DATA, 'cloud-notice.json')

test('ENOENT: acks returns {}', () => {
  assert.deepStrictEqual(cn.acks(), {})
})

test('seed acks then corrupt: acks() throws CLOUD_NOTICE_CORRUPT and keeps backup', () => {
  fs.mkdirSync(DATA, { recursive: true })
  const good = JSON.stringify({ acks: { openai: { at: new Date().toISOString(), version: cn.VERSION } } }, null, 2)
  fs.writeFileSync(ACK, good)
  fs.writeFileSync(ACK, good.slice(0, Math.floor(good.length / 2)))
  assert.throws(() => cn.acks(), (e) => e.code === 'CLOUD_NOTICE_CORRUPT')
  assert.strictEqual(fs.readFileSync(ACK, 'utf8'), good.slice(0, Math.floor(good.length / 2)))
  const backups = fs.readdirSync(DATA).filter((x) => x.includes('cloud-notice.json.corrupt-'))
  assert.ok(backups.length >= 1)
  fs.writeFileSync(ACK, good)
  assert.ok(cn.acks().openai)
})

test('garbage: acks() throws CLOUD_NOTICE_CORRUPT', () => {
  fs.mkdirSync(DATA, { recursive: true })
  const good = JSON.stringify({ acks: {} }, null, 2)
  fs.writeFileSync(ACK, good)
  fs.writeFileSync(ACK, '{not json')
  assert.throws(() => cn.acks(), (e) => e.code === 'CLOUD_NOTICE_CORRUPT')
  fs.writeFileSync(ACK, good)
})

test('corrupt file preserved by acknowledge (no overwrite)', () => {
  fs.mkdirSync(DATA, { recursive: true })
  fs.writeFileSync(ACK, '{not json')
  assert.throws(() => cn.acknowledge('openai'), (e) => e.code === 'CLOUD_NOTICE_CORRUPT')
  assert.strictEqual(fs.readFileSync(ACK, 'utf8'), '{not json')
  const backups = fs.readdirSync(DATA).filter((x) => x.includes('cloud-notice.json.corrupt-'))
  assert.ok(backups.length >= 1)
  fs.writeFileSync(ACK, JSON.stringify({ acks: {} }, null, 2))
})

test.after(() => { fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }) })
