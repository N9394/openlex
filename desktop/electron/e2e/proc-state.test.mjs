// Unit tests for the proc-state probes: a fake /proc tree on disk, no Electron.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseStat, readProcState, childrenOf, verdict, procReport, formatProcReport } from './proc-state.mjs'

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

test('an unreadable /proc root still reports the metric rows', () => {
  const r = procReport({ metrics: [{ pid: 100, type: 'Browser', cpu: 1 }], mainPid: 100, root: path.join(root, 'missing') })
  assert.equal(r.procs.length, 1)
  assert.equal(r.procs[0].verdict, 'unknown')
  assert.equal(r.procs[0].errors.status, 'ENOENT')
  assert.deepEqual(r.children, [])
})
