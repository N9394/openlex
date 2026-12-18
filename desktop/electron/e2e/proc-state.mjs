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
