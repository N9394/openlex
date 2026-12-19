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
  const out = { pid, threads: [], maps: null, errors: {} }
  // Memory maps of the process: used to correlate a futex uaddr with its mapping
  // (stack/heap/anonymous). Best-effort; EACCES is a recorded failure.
  try {
    const maps = fs.readFileSync(path.join(root, String(pid), 'maps'), 'utf8')
    out.maps = maps.trim().split('\n')
  } catch (e) { out.errors.maps = e.code || e.message }
  let tids = []
  try { tids = fs.readdirSync(taskDir).filter((n) => /^\d+$/.test(n)).map(Number).sort((a, b) => a - b) } catch (e) {
    out.errors.task = e.code || e.message
    return out
  }
  for (const tid of tids) {
    const base = path.join(taskDir, String(tid))
    const row = { tid, comm: null, state: null, wchan: null, syscall: null, utime: null, stime: null, samples: [] }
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
function parseSyscallFields(syscall) {
  if (!syscall || syscall === 'running') return null
  const parts = String(syscall).trim().split(/\s+/)
  if (parts.length < 2) return { nr: parts[0], args: [] }
  return { nr: parts[0], args: parts.slice(1) }
}

function lookupMap(maps, addrHex) {
  if (!Array.isArray(maps) || !addrHex || !/^0x[0-9a-f]+$/i.test(addrHex)) return null
  const addr = parseInt(addrHex, 16)
  if (!Number.isFinite(addr)) return null
  for (const line of maps) {
    const parts = line.split(/\s+/)
    if (parts.length < 2) continue
    const [range] = parts
    const [loS, hiS] = range.split('-')
    const lo = parseInt(loS, 16)
    const hi = parseInt(hiS, 16)
    if (Number.isFinite(lo) && Number.isFinite(hi) && addr >= lo && addr < hi) return line
  }
  return 'none'
}

function readMemU64(root, pid, addrHex) {
  if (!addrHex || !/^0x[0-9a-f]+$/i.test(addrHex)) return { value: null, error: 'bad-addr' }
  const addr = parseInt(addrHex, 16)
  if (!Number.isFinite(addr)) return { value: null, error: 'bad-addr' }
  const memPath = path.join(root, String(pid), 'mem')
  let fd
  try {
    fd = fs.openSync(memPath, 'r')
    const buf = Buffer.alloc(8)
    fs.readSync(fd, buf, 0, 8, addr)
    return { value: '0x' + buf.readBigUInt64LE().toString(16), error: null }
  } catch (e) {
    return { value: null, error: e.code || e.message }
  } finally {
    try { if (fd !== undefined) fs.closeSync(fd) } catch {}
  }
}

export async function threadReport(pid, { root = '/proc', sampleMs = 500, clkTck = 100, samples = 1 } = {}) {
  const snaps = []
  let t0 = Date.now()
  for (let i = 0; i < samples; i++) {
    snaps.push({ snap: readThreadSnapshot(pid, root), clockMs: Date.now() })
    if (i < samples - 1) await new Promise((resolve) => setTimeout(resolve, sampleMs))
  }
  const elapsedMs = Date.now() - t0
  const before = snaps[0].snap
  const after = snaps[snaps.length - 1].snap
  const diff = diffThreads(before, after, elapsedMs, clkTck)
  // Per-sample syscall/uaddr so a loop with fresh deadlines is distinguishable
  // from one wait object reused across samples. Clock reference is Date.now()
  // (ms since epoch) captured per sample for cross-sample correlation.
  diff.samples = snaps.map((entry, i) => {
    const sn = entry.snap
    return {
      index: i,
      at: i * sampleMs,
      clockMs: entry.clockMs,
      threads: sn.threads.map((t) => {
        const f = parseSyscallFields(t.syscall)
        const uaddr = f && f.args[0] ? f.args[0] : null
        const op = f && f.args[1] ? f.args[1] : null
        const val = f && f.args[2] ? f.args[2] : null
        const timeoutPtr = f && f.args[3] ? f.args[3] : null
        const uaddr2 = f && f.args[4] ? f.args[4] : null
        const val3 = f && f.args[5] ? f.args[5] : null
        const mapping = lookupMap(sn.maps, uaddr)
        // Best-effort: read the futex word at uaddr via /proc/<tid>/mem.
        // Unreadable is a recorded failure, not a blocker.
        const mem = uaddr ? readMemU64(root, t.tid, uaddr) : { value: null, error: null }
        return { tid: t.tid, comm: t.comm, syscall: t.syscall, wchan: t.wchan, uaddr, op, val, timeoutPtr, uaddr2, val3, mapping, mem }
      }),
    }
  })
  diff.maps = after.maps || before.maps || null
  diff.errors = { ...before.errors, ...after.errors }
  // Collect per-sample mem/map errors without throwing.
  for (const smp of diff.samples) {
    for (const t of smp.threads) {
      if (t.mem && t.mem.error) diff.errors[`${t.tid}.mem.sample${smp.index}`] = t.mem.error
    }
  }
  return diff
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
  // Repeated syscall samples: one wait object vs a loop with fresh deadlines.
  if (Array.isArray(report.samples) && report.samples.length > 1) {
    for (const smp of report.samples) {
      for (const t of smp.threads) {
        if (!t.syscall) continue
        const f = [`syscall=${t.syscall}`]
        if (t.timeoutPtr) f.push(`timeout=${t.timeoutPtr}`)
        if (t.uaddr2) f.push(`uaddr2=${t.uaddr2}`)
        if (t.val3) f.push(`val3=${t.val3}`)
        if (t.mapping) f.push(`mapping=${t.mapping === 'none' ? 'none' : t.mapping.split(/\s+/).slice(0, 6).join(' ')}`)
        if (t.mem) f.push(`mem=${t.mem.error ? `unreadable(${t.mem.error})` : t.mem.value}`)
        lines.push(`[harness-thread-sample] host=${host} pid=${report.pid} sample=${smp.index} at=${smp.at}ms clockMs=${smp.clockMs} tid=${t.tid} comm=${t.comm || '?'} ${f.join(' ')}`)
      }
    }
  }
  // Maps correlation for the main-thread futex uaddr (best-effort).
  if (Array.isArray(report.maps)) {
    const main = report.rows.find((r) => r.tid === report.pid) || report.rows[0]
    const m = main && main.syscall ? main.syscall.split(/\s+/)[1] : null
    if (m && /^0x[0-9a-f]+$/i.test(m)) {
      const hit = lookupMap(report.maps, m)
      lines.push(`[harness-maps] host=${host} pid=${report.pid} uaddr=${m} mapping=${hit || 'none'}`)
    }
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
