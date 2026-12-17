import test from 'node:test'
import assert from 'node:assert/strict'
import { median, stats, slope, knee, firstAbove, mergeSnapshots } from './doc-peak-rss.mjs'

test('median and range', () => {
  assert.equal(median([3, 1, 2]), 2)
  assert.equal(median([4, 1, 3, 2]), 2.5)
  assert.deepEqual(stats([5, 1, 3]), { median: 3, min: 1, max: 5, n: 3 })
  assert.equal(median([]), null)
})

test('slope is the least-squares MB per page', () => {
  assert.equal(slope([{ x: 0, y: 0 }, { x: 10, y: 20 }]), 2)
  assert.equal(slope([{ x: 1, y: 5 }, { x: 2, y: 5 }]), 0)
  assert.equal(slope([{ x: 1, y: 5 }]), 0)
})

test('knee fires when the marginal cost per page doubles', () => {
  // 0.2 MB/page up to 50, then 0.5 MB/page: knee at 200.
  const points = [{ pages: 10, rssMB: 80 }, { pages: 50, rssMB: 88 }, { pages: 200, rssMB: 163 }, { pages: 500, rssMB: 313 }]
  assert.equal(knee(points), 200)
  // Flat growth has no knee.
  assert.equal(knee([{ pages: 10, rssMB: 80 }, { pages: 50, rssMB: 81 }, { pages: 200, rssMB: 84 }, { pages: 500, rssMB: 90 }]), null)
  // Too few points is no knee.
  assert.equal(knee([{ pages: 10, rssMB: 80 }]), null)
})

test('firstAbove reports the first size over budget', () => {
  const points = [{ pages: 10, rssMB: 80 }, { pages: 50, rssMB: 300 }, { pages: 200, rssMB: 700 }]
  assert.equal(firstAbove(points, 512), 200)
  assert.equal(firstAbove(points, 1000), null)
})

test('mergeSnapshots keeps both axes, lets a fresh point win, and drops a point that became readable', () => {
  const old = { host: 'h', budgetMB: 512, points: { 'pdf:10': { rssMB: 1 }, 'pdf:5mb': { rssMB: 9 } }, unreadable: [{ key: 'docx:50mb', error: 'cap' }] }
  const fresh = { host: 'h', budgetMB: 512, points: { 'pdf:10': { rssMB: 2 }, 'docx:50mb': { rssMB: 3 } }, unreadable: [{ key: 'docx:100mb', error: 'skipped' }] }
  const m = mergeSnapshots(old, fresh)
  assert.deepEqual(m.points, { 'pdf:10': { rssMB: 2 }, 'pdf:5mb': { rssMB: 9 }, 'docx:50mb': { rssMB: 3 } })
  assert.deepEqual(m.unreadable, [{ key: 'docx:100mb', error: 'skipped' }])
})
