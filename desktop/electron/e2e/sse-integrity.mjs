// SSE frame integrity: every frame the engine wrote, the hub parsed and the
// IPC hop forwarded must be delivered to the renderer.
//
// The traces come from OPENLEX_SSE_TRACE and are counters local to one hop:
//   [sse-engine]  #n type     sidecar/src/server.js (stderr of the engine)
//   [sse-hub]     #n type     desktop/electron/main/hub-client.js (main stderr)
//   [sse-ipc]     forward #n type  desktop/electron/main/engine-ipc.js (main stderr)
//   [sse-preload] #n type     desktop/electron/main/preload.js (renderer console)
// Each counter restarts at #1 for every stream, so a stream is identified by
// the reset. The historical bug this guards: the preload removed its listener
// when the invoke reply arrived, losing the last queued frame - the hub had
// forwarded 10 and the renderer received 9, and nothing failed.
//
// Limits: streams are matched by ordinal, so concurrent interleaved streams
// are reported as an error instead of being silently mis-grouped; an aborted
// stream may legitimately leave the engine ahead of the downstream hops.

/** One regex per hop; the number is the frame ordinal, then the event type. */
const HOPS = [
  ['engine', /^\[sse-engine\] #(\d+) (\S+)/],
  ['hub', /^\[sse-hub\] #(\d+) (\S+)/],
  ['ipc', /^\[sse-ipc\] forward #(\d+) (\S+)/],
  ['preload', /^\[sse-preload\] #(\d+) (\S+)/],
]

export const HOP_ORDER = ['engine', 'hub', 'ipc', 'preload']

/**
 * Group trace lines into per-hop streams of event types.
 * @param {string[]} lines raw log lines from every hop, any order per hop.
 * @returns {{streams: Record<string, string[][]>, errors: string[]}}
 */
export function parseSseTrace(lines) {
  const streams = Object.fromEntries(HOP_ORDER.map((hop) => [hop, []]))
  const errors = []
  for (const raw of lines || []) {
    const line = String(raw).trim()
    for (const [hop, re] of HOPS) {
      const m = line.match(re)
      if (!m) continue
      const seq = Number(m[1])
      const type = m[2]
      const own = streams[hop]
      if (seq === 1) own.push([])
      else if (!own.length || seq !== own[own.length - 1].length + 1) {
        errors.push(`${hop}: unexpected #${seq} ${type} (interleaved streams or a lost line)`)
        break
      }
      own[own.length - 1].push(type)
      break
    }
  }
  return { streams, errors }
}

/**
 * Compare each hop's streams against the engine's, in order.
 * @param {string[]} lines raw log lines from every hop.
 * @returns {{ok: boolean, counts: Record<string, number>, streams: number,
 *   mismatches: Array<{stream: number, hop: string, index: number, expected: string,
 *   got: string | null}>, errors: string[]}}
 */
export function checkSseIntegrity(lines) {
  const { streams, errors } = parseSseTrace(lines)
  const counts = Object.fromEntries(HOP_ORDER.map((hop) => [hop, streams[hop].length]))
  const mismatches = []
  const total = counts.engine || 0
  for (let i = 0; i < total; i++) {
    const expected = streams.engine[i]
    for (const hop of HOP_ORDER.slice(1)) {
      const got = streams[hop][i] || []
      const n = Math.max(expected.length, got.length)
      for (let j = 0; j < n; j++) {
        if (expected[j] !== got[j]) {
          mismatches.push({ stream: i + 1, hop, index: j + 1, expected: expected[j] ?? null, got: got[j] ?? null })
          break
        }
      }
    }
  }
  // A downstream hop with more streams than the engine is its own defect.
  for (const hop of HOP_ORDER.slice(1)) {
    if (counts[hop] > total) mismatches.push({ stream: total + 1, hop, index: 1, expected: null, got: 'extra stream' })
  }
  return {
    ok: mismatches.length === 0 && errors.length === 0,
    counts,
    streams: total,
    sequences: Object.fromEntries(HOP_ORDER.map((hop) => [hop, streams[hop]])),
    mismatches,
    errors,
  }
}

/** One-line human sentence for a failed check, naming the first missing frame. */
export function describeSseFailure(report) {
  const m = report.mismatches[0]
  if (m) {
    return `SSE frame lost: stream ${m.stream} ${m.hop} #${m.index} expected ${m.expected ?? '(none)'} got ${m.got ?? '(none)'}`
  }
  return `SSE trace not usable: ${report.errors[0] || 'unknown error'}`
}
