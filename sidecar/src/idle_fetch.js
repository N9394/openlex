"use strict"
/**
 * Idle timeout for streamed responses: a connection that sends nothing for
 * `idleMs` is aborted, while a slow but live transfer is left alone.
 *
 * A total timeout is wrong for downloads and model pulls (a large file on a
 * slow line is not an error); a stalled socket is. Use:
 *
 *   const idle = idleSignal(60000)
 *   try {
 *     const res = await fetch(url, { signal: idle.signal })
 *     for await (const chunk of res.body) { idle.touch(); … }
 *   } finally { idle.clear() }
 */

function idleSignal(idleMs) {
  const ac = new AbortController()
  let timer = null
  const arm = () => {
    clearTimeout(timer)
    timer = setTimeout(() => ac.abort(new Error(`no data for ${Math.round(idleMs / 1000)} s`)), idleMs)
    if (timer.unref) timer.unref()
  }
  arm()
  return { signal: ac.signal, touch: arm, clear: () => clearTimeout(timer) }
}

module.exports = { idleSignal }
