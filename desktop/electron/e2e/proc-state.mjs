// Process-state probes for a stalled Electron renderer.
//
// The CI-only journey stall shows the document served and finished, but no
// commit, no dom-ready and no crash event. "The renderer's main thread is
// busy in JS", "blocked in a syscall", and "no renderer process at all" need
// different fixes, and app.getAppMetrics() alone only gives the pid and CPU.
// These helpers add /proc state (Linux), keep every read non-throwing, and
// turn one probe into a verdict. Pure file readers: unit-tested against a
// fake /proc tree, no Electron needed.
import fs from 'node:fs'
import path from 'node:path'

/**
 * Parse one /proc/<pid>/stat line into pid, comm, state and ppid.
 * @param {string} line the raw stat line.
 * @returns {{pid: number, comm: string, state: string, ppid: number}|null}
 */
export function parseStat(line) {
  const open = line.indexOf('(')
  const close = line.lastIndexOf(')')
  if (open < 0 || close < 0) return null
  const rest = line.slice(close + 2).trim().split(/\s+/)
  return { pid: Number(line.slice(0, open).trim()), comm: line.slice(open + 1, close), state: rest[0], ppid: Number(rest[1]) }
}

/**
 * Read the fields that tell "busy" from "blocked" for one pid; never throws.
 * @param {number} pid process id.
 * @param {string} [root] proc filesystem root (a temp dir in tests).
 * @returns {{pid: number, state: string|null, threads: number|null,
 *   wchan: string|null, stack: string[]|null, errors: Record<string, string>}}
 */
export function readProcState(pid, root = '/proc') {
  const base = path.join(root, String(pid))
  const out = { pid, state: null, threads: null, wchan: null, stack: null, errors: {} }
  try {
    const status = fs.readFileSync(path.join(base, 'status'), 'utf8')
    out.state = status.match(/^State:\s*(.+)$/m)?.[1] || null
    out.threads = Number(status.match(/^Threads:\s*(\d+)/m)?.[1] || 0) || null
  } catch (e) { out.errors.status = e.code || e.message }
  try {
    out.wchan = fs.readFileSync(path.join(base, 'wchan'), 'utf8').trim() || 'running'
  } catch (e) { out.errors.wchan = e.code || e.message }
  try {
    out.stack = fs.readFileSync(path.join(base, 'stack'), 'utf8').trim().split('\n')
  } catch (e) { out.errors.stack = e.code || e.message }
  return out
}

/**
 * Direct children of ppid, sorted by pid.
 * @param {number} ppid parent process id.
 * @param {string} [root] proc filesystem root.
 * @returns {Array<{pid: number, comm: string, state: string, ppid: number}>}
 */
export function childrenOf(ppid, root = '/proc') {
  const out = []
  let names = []
  try { names = fs.readdirSync(root) } catch { return out }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue
    try {
      const st = parseStat(fs.readFileSync(path.join(root, name, 'stat'), 'utf8'))
      if (st && st.ppid === ppid) out.push(st)
    } catch { /* raced away */ }
  }
  return out.sort((a, b) => a.pid - b.pid)
}

/**
 * One-word verdict for a process row.
 * @param {{pid?: number, state?: string|null, wchan?: string|null, cpu?: number|null}} row
 * @returns {string} absent | busy | running | blocked:<wchan> | unknown
 */
export function verdict(row) {
  if (!row.pid) return 'absent'
  if (typeof row.cpu === 'number' && row.cpu >= 50) return 'busy'
  if (row.wchan && !['0', 'running'].includes(row.wchan)) return `blocked:${row.wchan}`
  if (row.state && /^R/.test(row.state)) return 'running'
  return 'unknown'
}

/**
 * Combine app.getAppMetrics() with /proc state and the tree below the main pid.
 * @param {{metrics: Array<{pid: number, type: string, cpu?: number|null}>,
 *   mainPid: number, root?: string}} input
 * @returns {{metrics: Array<object>, procs: Array<object>, children: Array<object>}}
 */
export function procReport({ metrics, mainPid, root = '/proc' }) {
  const procs = (metrics || []).map((m) => {
    const p = readProcState(m.pid, root)
    return { type: m.type, pid: m.pid, cpu: m.cpu ?? null, state: p.state, threads: p.threads, wchan: p.wchan, stack: p.stack, errors: p.errors, verdict: verdict({ pid: m.pid, cpu: m.cpu, state: p.state, wchan: p.wchan }) }
  })
  const children = []
  const seen = new Set()
  let level = [mainPid]
  for (let depth = 0; depth < 3 && level.length; depth++) {
    const next = []
    for (const pid of level) {
      for (const c of childrenOf(pid, root)) {
        if (seen.has(c.pid)) continue
        seen.add(c.pid)
        children.push({ ...c, parent: pid, depth })
        next.push(c.pid)
      }
    }
    level = next
  }
  return { metrics: metrics || [], procs, children }
}

/**
 * Parse one /proc/<pid>/task/<tid>/stat line into tid, comm, state and CPU ticks.
 * @param {string} line the raw thread stat line.
 * @returns {{tid: number, comm: string, state: string, utime: number, stime: number}|null}
 */
export function parseThreadStat(line) {
  const open = line.indexOf('(')
  const close = line.lastIndexOf(')')
  if (open < 0 || close < 0) return null
  const rest = line.slice(close + 2).trim().split(/\s+/)
  return { tid: Number(line.slice(0, open).trim()), comm: line.slice(open + 1, close), state: rest[0], utime: Number(rest[11]), stime: Number(rest[12]) }
}

/**
 * Read every thread of one pid: name, state, wchan and cumulative CPU ticks.
 * @param {number} pid process id.
 * @param {string} [root] proc filesystem root (a temp dir in tests).
 * @returns {{pid: number, threads: Array<{tid: number, comm: string|null, state: string|null,
 *   wchan: string|null, syscall: string|null, utime: number|null, stime: number|null}>,
 *   errors: Record<string, string>}}
 */
export function readThreadSnapshot(pid, root = '/proc') {
  const taskDir = path.join(root, String(pid), 'task')
  const out = { pid, threads: [], errors: {} }
  let tids = []
  try { tids = fs.readdirSync(taskDir).filter((n) => /^\d+$/.test(n)).map(Number).sort((a, b) => a - b) } catch (e) {
    out.errors.task = e.code || e.message
    return out
  }
  for (const tid of tids) {
    const base = path.join(taskDir, String(tid))
    const row = { tid, comm: null, state: null, wchan: null, syscall: null, utime: null, stime: null }
    try { row.comm = fs.readFileSync(path.join(base, 'comm'), 'utf8').trim() } catch (e) { out.errors[`${tid}.comm`] = e.code || e.message }
    try {
      const st = parseThreadStat(fs.readFileSync(path.join(base, 'stat'), 'utf8'))
      if (st) { row.state = st.state; row.utime = st.utime; row.stime = st.stime }
    } catch (e) { out.errors[`${tid}.stat`] = e.code || e.message }
    try { row.wchan = fs.readFileSync(path.join(base, 'wchan'), 'utf8').trim() || 'running' } catch (e) { out.errors[`${tid}.wchan`] = e.code || e.message }
    // The blocked syscall and its arguments: for a futex wait this carries the
    // futex op and uaddr, which wchan alone cannot name.
    try {
      const sc = fs.readFileSync(path.join(base, 'syscall'), 'utf8').trim()
      row.syscall = sc === 'running' ? null : sc
    } catch (e) { out.errors[`${tid}.syscall`] = e.code || e.message }
    out.threads.push(row)
  }
  return out
}

/**
 * Per-thread CPU between two snapshots, plus a wchan grouping of the last one.
 * @param {{pid: number, threads: Array<object>}} before first snapshot.
 * @param {{pid: number, threads: Array<object>}} after second snapshot.
 * @param {number} elapsedMs wall time between the snapshots.
 * @param {number} [clkTck] kernel USER_HZ (100 on the runners).
 * @returns {{pid: number, elapsedMs: number, rows: Array<object>, groups: Array<{wchan: string, tids: number[]}>}}
 */
export function diffThreads(before, after, elapsedMs, clkTck = 100) {
  const prev = new Map(before.threads.map((t) => [t.tid, t]))
  const rows = after.threads.map((t) => {
    const p = prev.get(t.tid)
    const ticks = p && typeof p.utime === 'number' && typeof t.utime === 'number' ? (t.utime + t.stime) - (p.utime + p.stime) : null
    const cpuPct = ticks === null || elapsedMs <= 0 ? null : Math.round((ticks / (clkTck * (elapsedMs / 1000))) * 1000) / 10
    return { ...t, ticks, cpuPct }
  })
  const byWchan = new Map()
  for (const r of rows) {
    const key = r.wchan || '?'
    if (!byWchan.has(key)) byWchan.set(key, [])
    byWchan.get(key).push(r.tid)
  }
  const groups = [...byWchan.entries()].map(([wchan, tids]) => ({ wchan, tids })).sort((a, b) => b.tids.length - a.tids.length || a.wchan.localeCompare(b.wchan))
  return { pid: after.pid, elapsedMs, rows, groups }
}

/**
 * Sample the threads of one pid twice, half a second apart, and diff their CPU.
 * @param {number} pid process id.
 * @param {{root?: string, sampleMs?: number, clkTck?: number}} [opts]
 * @returns {Promise<{pid: number, elapsedMs: number, rows: Array<object>,
 *   groups: Array<{wchan: string, tids: number[]}>, errors: Record<string, string>}>}
 */
export async function threadReport(pid, { root = '/proc', sampleMs = 500, clkTck = 100 } = {}) {
  const before = readThreadSnapshot(pid, root)
  const t0 = Date.now()
  await new Promise((resolve) => setTimeout(resolve, sampleMs))
  const after = readThreadSnapshot(pid, root)
  const diff = diffThreads(before, after, Date.now() - t0, clkTck)
  return { ...diff, errors: { ...before.errors, ...after.errors } }
}

/**
 * Human lines for a thread report: one line per thread, then one per shared wchan.
 * @param {{pid: number, elapsedMs: number, rows: Array<object>, groups: Array<{wchan: string, tids: number[]}>,
 *   errors?: Record<string, string>}} report
 * @param {string} [host] process type the pid belongs to (Tab, Browser, ...).
 * @returns {string[]}
 */
export function formatThreadReport(report, host = 'Tab') {
  const lines = [`[harness-thread] host=${host} pid=${report.pid} threads=${report.rows.length} over ${report.elapsedMs} ms`]
  for (const r of report.rows) {
    const cpu = r.cpuPct === null ? '?' : `${r.cpuPct}%`
    const syscall = r.syscall ? ` syscall=${r.syscall}` : ''
    lines.push(`[harness-thread] host=${host} pid=${report.pid} tid=${r.tid} comm=${r.comm || '?'} state=${r.state || '?'} wchan=${r.wchan || '?'} cpu=${cpu} ticks=${r.ticks === null ? '?' : r.ticks}${syscall}`)
  }
  for (const g of report.groups) {
    if (g.tids.length < 2) continue
    lines.push(`[harness-thread] host=${host} pid=${report.pid} shared wchan=${g.wchan} count=${g.tids.length} tids=${g.tids.join(',')}`)
  }
  const err = Object.entries(report.errors || {}).map(([k, v]) => `${k}=${v}`).join(' ')
  if (err) lines.push(`[harness-thread] host=${host} pid=${report.pid} unreadable(${err})`)
  return lines
}

/**
 * Human lines for a report; one line per metric row and per child.
 * @param {{procs: Array<object>, children: Array<object>}} report
 * @returns {string[]}
 */
export function formatProcReport(report) {
  const lines = []
  for (const p of report.procs) {
    const err = Object.entries(p.errors || {}).map(([k, v]) => `${k}=${v}`).join(' ')
    lines.push(`[harness-proc] type=${p.type} pid=${p.pid} cpu=${p.cpu} state=${p.state || '?'} threads=${p.threads || '?'} wchan=${p.wchan || '?'} verdict=${p.verdict}${err ? ` unreadable(${err})` : ''}`)
  }
  for (const c of report.children) {
    lines.push(`[harness-proc] tree depth=${c.depth} parent=${c.parent} pid=${c.pid} comm=${c.comm} state=${c.state}`)
  }
  return lines
}
