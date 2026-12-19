// Unit tests for the proc-state probes: a fake /proc tree on disk, no Electron.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseStat, readProcState, childrenOf, verdict, procReport, formatProcReport,
  parseThreadStat, readThreadSnapshot, diffThreads, threadReport, formatThreadReport } from './proc-state.mjs'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-proc-'))
const write = (rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text) }

// main 100 -> zygote 101 -> renderer 102; a sibling utility 103
write('100/stat', '100 (electron) S 1 100 100 0 -1\n')
write('100/status', 'Name:\telectron\nState:\tS (sleeping)\nThreads:\t21\n')
write('100/wchan', 'do_epoll_wait\n')
write('100/stack', '[<0>] do_epoll_wait\n')
write('101/stat', '101 (zygote) S 100 101 101 0 -1\n')
write('102/stat', '102 (electron) R 101 102 102 0 -1\n')
write('102/status', 'Name:\telectron\nState:\tR (running)\nThreads:\t9\n')
write('102/wchan', '0\n')
write('102/stack', '[<0>] entry_SYSCALL_64\n')
write('103/stat', '103 (electron) S 100 103 103 0 -1\n')

test('parseStat handles a comm with spaces and parentheses', () => {
  assert.deepEqual(parseStat('7 (Web Content (x)) S 1 7 7 0 -1'), { pid: 7, comm: 'Web Content (x)', state: 'S', ppid: 1 })
  assert.equal(parseStat('not a stat line'), null)
})

test('readProcState reads state, threads, wchan and stack', () => {
  const p = readProcState(102, root)
  assert.equal(p.state, 'R (running)')
  assert.equal(p.threads, 9)
  assert.equal(p.wchan, '0')
  assert.deepEqual(p.errors, {})
})

test('a vanished pid is an error row, never a throw', () => {
  const p = readProcState(999, root)
  assert.equal(p.state, null)
  assert.equal(p.errors.status, 'ENOENT')
})

test('childrenOf walks the tree below a pid', () => {
  assert.deepEqual(childrenOf(100, root).map((c) => c.pid), [101, 103])
  assert.deepEqual(childrenOf(101, root).map((c) => c.pid), [102])
  assert.deepEqual(childrenOf(102, root), [])
})

test('verdict separates busy, blocked, running and absent', () => {
  assert.equal(verdict({ pid: 0 }), 'absent')
  assert.equal(verdict({ pid: 5, cpu: 93 }), 'busy')
  assert.equal(verdict({ pid: 5, cpu: 1, wchan: 'futex_wait_queue' }), 'blocked:futex_wait_queue')
  assert.equal(verdict({ pid: 5, cpu: 1, wchan: '0', state: 'R (running)' }), 'running')
  assert.equal(verdict({ pid: 5, cpu: 1, wchan: '0', state: 'S (sleeping)' }), 'unknown')
})

test('procReport joins metrics with /proc state and the child tree', () => {
  const r = procReport({ metrics: [{ pid: 100, type: 'Browser', cpu: 2 }, { pid: 102, type: 'Tab', cpu: 90 }], mainPid: 100, root })
  assert.deepEqual(r.procs.map((p) => [p.type, p.verdict]), [['Browser', 'blocked:do_epoll_wait'], ['Tab', 'busy']])
  assert.deepEqual(r.children.map((c) => [c.pid, c.depth]), [[101, 0], [103, 0], [102, 1]])
  const lines = formatProcReport(r)
  assert.match(lines[0], /type=Browser pid=100 .*verdict=blocked:do_epoll_wait/)
  assert.ok(lines.some((l) => /tree depth=1 parent=101 pid=102 comm=electron/.test(l)))
})

// Threads of the Tab process 102: two wait on the same futex, one runs.
write('102/task/102/comm', 'electron\n')
write('102/task/102/stat', '102 (electron) S 101 102 102 0 -1 0 0 0 0 0 10 5\n')
write('102/task/102/wchan', 'futex_do_wait\n')
write('102/task/102/syscall', '202 0x7f0000001000 0x80 0x1 0x0 0x0 0x0\n')
write('102/task/1021/comm', 'Chrome_IOThread\n')
write('102/task/1021/stat', '1021 (Chrome_IOThread) S 101 102 102 0 -1 0 0 0 0 0 4 2\n')
write('102/task/1021/wchan', 'futex_do_wait\n')
write('102/task/1021/syscall', '202 0x7f0000002000 0x80 0x1 0x0 0x0 0x0\n')
write('102/task/1022/comm', 'Compositor\n')
write('102/task/1022/stat', '1022 (Compositor) R 101 102 102 0 -1 0 0 0 0 0 7 4\n')
write('102/task/1022/wchan', '0\n')
write('102/task/1022/syscall', 'running\n')

test('parseThreadStat keeps a comm with parentheses and the CPU ticks', () => {
  assert.deepEqual(parseThreadStat('9 (Thread (x)) S 1 9 9 0 -1 0 0 0 0 0 3 4'), { tid: 9, comm: 'Thread (x)', state: 'S', utime: 3, stime: 4 })
  assert.equal(parseThreadStat('not a stat line'), null)
})

test('readThreadSnapshot lists every thread sorted by tid', () => {
  const s = readThreadSnapshot(102, root)
  assert.deepEqual(s.threads.map((t) => t.tid), [102, 1021, 1022])
  assert.deepEqual(s.threads.map((t) => t.comm), ['electron', 'Chrome_IOThread', 'Compositor'])
  assert.equal(s.threads[1].wchan, 'futex_do_wait')
  assert.match(s.threads[1].syscall, /^202 0x7f0000002000 0x80/)
  assert.equal(s.threads[2].syscall, null)
  assert.deepEqual(s.errors, { maps: "ENOENT" })
})

test('a pid without a task dir is an error row, never a throw', () => {
  const s = readThreadSnapshot(999, root)
  assert.deepEqual(s.threads, [])
  assert.equal(s.errors.task, 'ENOENT')
})

test('diffThreads computes per-thread CPU and groups threads by wchan', () => {
  const before = readThreadSnapshot(102, root)
  const after = { pid: 102, threads: before.threads.map((t) => ({ ...t, utime: t.utime + 5, stime: t.stime })) }
  const d = diffThreads(before, after, 500)
  // 5 ticks over half a second at 100 Hz is 10 %.
  assert.deepEqual(d.rows.map((r) => [r.tid, r.ticks, r.cpuPct]), [[102, 5, 10], [1021, 5, 10], [1022, 5, 10]])
  assert.deepEqual(d.groups.map((g) => [g.wchan, g.tids]), [['futex_do_wait', [102, 1021]], ['0', [1022]]])
})

test('threadReport samples twice and formatThreadReport names the shared futex', async () => {
  const r = await threadReport(102, { root, sampleMs: 20 })
  assert.equal(r.rows.length, 3)
  assert.ok(r.elapsedMs >= 0)
  const lines = formatThreadReport(r, 'Tab')
  assert.match(lines[0], /host=Tab pid=102 threads=3/)
  assert.ok(lines.some((l) => /shared wchan=futex_do_wait count=2 tids=102,1021/.test(l)))
  assert.ok(!lines.some((l) => /shared wchan=0/.test(l)))
  assert.ok(lines.some((l) => /tid=1022 comm=Compositor state=R wchan=0/.test(l)))
  assert.ok(lines.some((l) => /tid=102 comm=electron .*syscall=202 0x7f0000001000/.test(l)))
})

test('formatThreadReport keeps unreadable fields visible', async () => {
  const r = await threadReport(999, { root, sampleMs: 1 })
  const lines = formatThreadReport(r, 'Browser')
  assert.match(lines[0], /host=Browser pid=999 threads=0/)
  assert.ok(lines.some((l) => /unreadable\(/.test(l) && /task=ENOENT/.test(l)))
})

test('an unreadable /proc root still reports the metric rows', () => {
  const r = procReport({ metrics: [{ pid: 100, type: 'Browser', cpu: 1 }], mainPid: 100, root: path.join(root, 'missing') })
  assert.equal(r.procs.length, 1)
  assert.equal(r.procs[0].verdict, 'unknown')
  assert.equal(r.procs[0].errors.status, 'ENOENT')
  assert.deepEqual(r.children, [])
})

// maps + repeated syscall samples
write('200/task/200/comm', 'electron\n')
write('200/task/200/stat', '200 (electron) S 1 200 200 0 -1 0 0 0 0 0 1 2\n')
write('200/task/200/wchan', 'futex_do_wait\n')
write('200/task/200/syscall', '202 0x7fff00001000 0x89 0x0 0x7fff00000fe0 0x0 0xffffffff 0x7fff00000f00 0x7f0000000000\n')
write('200/maps', '7fff00000000-7fff00002000 rw-p 00000000 00:00 0 [stack]\n')

test('threadReport repeated samples record syscall per sample', async () => {
  const r = await threadReport(200, { root, sampleMs: 10, samples: 2 })
  assert.equal(r.samples.length, 2)
  assert.ok(r.samples[0].threads.some((t) => /202 0x7fff00001000/.test(t.syscall)))
  const lines = formatThreadReport(r, 'Tab')
  assert.ok(lines.some((l) => /harness-thread-sample/.test(l) && /sample=0/.test(l)))
  assert.ok(lines.some((l) => /harness-maps/.test(l) && /mapping=.*\[stack\]/.test(l)))
})

test('threadReport records maps read errors without throwing', async () => {
  const r = await threadReport(999, { root, sampleMs: 1, samples: 1 })
  assert.equal(r.maps, null)
  assert.equal(r.errors.maps, 'ENOENT')
})
