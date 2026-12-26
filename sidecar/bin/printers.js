"use strict"
/**
 * Plain output for the CLI commands when the terminal app's own printers
 * (tui/cli.mjs) are not there. The plain commands (`ask`, `review`,
 * `analyse`, `record`, …) must never depend on the TUI being installed:
 * they borrow its friendly printers when tui/ shipped with the engine
 * (the normal case since the packaging fix), and fall back to this module
 * when it did not — degraded wording, same commands, same answers, and
 * ASCII-safe text so nothing mojibakes on a legacy codepage console.
 *
 * The interfaces mirror tui/cli.mjs: askPrinter()/workPrinter() return
 * { onEvent, finish, … } writing progress to stderr; recordText() and
 * verifyText() render the AI record as plain text for stdout.
 */

const { friendly } = require('./friendly')

const TRANSLITERATE = { ä: 'ae', ö: 'oe', ü: 'ue', Ä: 'Ae', Ö: 'Oe', Ü: 'Ue', ß: 'ss', é: 'e', è: 'e', ê: 'e', à: 'a', á: 'a', â: 'a', ç: 'c', ñ: 'n', ø: 'o', å: 'a', æ: 'ae', œ: 'oe' }

/**
 * Text that survives any console codepage: letters are transliterated
 * (ü → ue, ß → ss — never silently deleted: a matter named "Kündigung"
 * must stay findable in the record), symbols become ASCII.
 */
function asciiText(s) {
  return String(s ?? '')
    .replace(/[äöüÄÖÜßéèêàáâçñøåæœ]/g, (c) => TRANSLITERATE[c] || c)
    .replace(/✓/g, '+').replace(/✗/g, 'x').replace(/[—–]/g, '-').replace(/…/g, '...')
    .replace(/·/g, '|').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[×]/g, 'x')
    .replace(/[^\x20-\x7E\n\t]/g, '')
}

/**
 * The one data-egress line every run ends with, from the `model` events
 * seen ({ provider, label, local, … }): where the content went, in one
 * plain sentence. Empty when no model reported (say nothing unknown).
 */
function dataFooter(seen) {
  if (!seen.length) return ''
  const cloud = seen.filter((m) => !m.local)
  const away = [...new Set(cloud.map((m) => m.label || m.provider).filter(Boolean))]
  if (!cloud.length) return 'Stayed on this computer (no service outside this machine was used)'
  return away.length
    ? `Sent to: ${away.join(', ')} - see "openlex record" for what exactly was sent`
    : 'Sent to an AI service - see "openlex record" for what exactly was sent'
}

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** "29 Oct 2026 14:02" (fixed English, local time) — same words as tui/cli.mjs. */
function recordWhen(iso) {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return `${d.getDate()} ${MON[d.getMonth()]} ${d.getFullYear()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** One entry's first line: a mark that does not rely on colour, when, what, from where. */
function recordHead(x) {
  const mark = x.outcome === 'failed' ? 'x' : x.left ? '!' : '+'
  return asciiText(`${mark} ${recordWhen(x.at)} | ${x.title}${x.window ? ` (${x.window})` : ''}`)
}

/** The record as plain text for `openlex record` (fallback rendering). */
function recordText(r, { cmd = 'openlex record' } = {}) {
  const v = r?.verify
  const out = [asciiText(`AI record - ${r.matter ? r.matter.title || r.matter.id : 'all matters'}`),
    asciiText(`${r?.summary?.text || 'Nothing recorded yet'}${v ? ` | ${v.ok ? 'record intact +' : 'record changed x'}` : ''}`)]
  if (r.verify && !r.verify.ok) out.push(asciiText(`x ${r.verify.text}`))
  out.push('')
  if (!r.entries.length) out.push(r.total ? 'Nothing on this page.' : 'Nothing recorded for this selection yet. Each question and each larger piece of work is listed here.')
  for (const x of r.entries) {
    out.push(recordHead(x))
    for (const l of x.lines) out.push(`    ${asciiText(l)}`)
  }
  out.push('')
  if (r.nextCursor) out.push(`Showing ${r.entries.length} of ${r.total}. More: ${cmd} --limit ${Math.min(500, r.total)}`)
  out.push(asciiText(`! = something left this computer | Export: ${cmd} --export pdf | Check: ${cmd} --verify`))
  return out.join('\n')
}

/** `openlex record --verify` (fallback rendering). */
function verifyText(v) {
  const out = [asciiText(`${v.ok ? '+' : 'x'} ${v.text}`), `Fingerprint: ${v.fingerprint}`]
  for (const f of v.files) out.push(asciiText(`  ${f.ok ? '+' : 'x'} ${f.name}: ${f.entries} line${f.entries === 1 ? '' : 's'}${f.broken ? ` - ${f.broken.why}` : ''}`))
  for (const f of v.files) for (const n of f.notes || []) out.push(asciiText(`  Note: ${n}`))
  out.push('This check finds changed, removed or moved lines. It cannot stop someone with access to this computer from rewriting the files; keep an export as proof.')
  return out.join('\n')
}

/**
 * Fallback for `openlex ask`: the answer text goes to stdout (the caller
 * writes it and calls wrote()); step and error lines go to stderr in plain
 * words. No spinner, no explanation layer — the commands still work.
 */
function askPrinter({ out = process.stderr } = {}) {
  let errored = false
  let shown = ''
  const models = []
  const say = (t) => { t = asciiText(t); if (t && t !== shown) { shown = t; out.write(`${asciiText(t)}\n`) } }
  return {
    onEvent(ev) {
      if (ev.type === 'model') { models.push(ev); return }
      if (ev.type === 'error') { errored = true; out.write(`! ${friendly(ev.message)}\n`); return }
      if (ev.type === 'warning') say(`! ${ev.message || ''}`)
      else if (ev.type === 'skill') say(`  ${ev.title || ev.name || ''}`)
      else if (ev.type === 'step') say(`  ${ev.text || ev.title || ev.name || String(ev.tool || ev.kind || '').replace(/_/g, ' ')}`)
    },
    wrote() {},
    pause() {},
    resume() { shown = '' },
    finish() { const d = dataFooter(models); if (d) out.write(`${d}\n`) },
    get activity() { return { failed: errored } },
  }
}

/**
 * Fallback for the workflows (`review`, `analyse`, …): one line per
 * document ("Document 3 of 12: Lease 3.docx"), errors in plain words, and
 * a short done line. The caller prints the result summary and file paths.
 */
function workPrinter(kind, { out = process.stderr } = {}) {
  let last = ''
  const models = []
  const named = new Set() // documents already announced (multi-part docs report per part)
  return {
    onEvent(ev) {
      if (ev.type === 'model') { models.push(ev); return }
      if (ev.type === 'error') { out.write(`! ${friendly(ev.message)}\n`); return }
      if (ev.type !== 'progress') return
      const unit = kind === 'translate' ? 'Part' : 'Document'
      let t
      if (ev.name && ev.total) {
        // Multi-part documents report per part under one name: announce once.
        // (Translate reports per part too, but there the part IS the unit.)
        if (kind !== 'translate') {
          if (named.has(ev.name)) return
          named.add(ev.name)
        }
        t = ev.index != null ? `${unit} ${ev.index} of ${ev.total}: ${ev.name}` : `${unit}: ${ev.name}`
      } else t = ev.name || ev.text || ev.note || ''
      if (!t || t === last) return
      last = t
      out.write(`  ${asciiText(t)}\n`)
    },
    finish(done) {
      if (!done) return
      const stats = Object.entries(done.stats || {}).filter(([, v]) => typeof v !== 'object').map(([k, v]) => `${v} ${k}`)
      out.write(`${asciiText(stats.length ? `Done: ${stats.join(', ')}` : 'Done')}${done.files?.length ? ` - saved ${done.files.length} file${done.files.length === 1 ? '' : 's'}` : ''}\n`)
      const d = dataFooter(models)
      if (d) out.write(`${d}\n`)
    },
  }
}

module.exports = { asciiText, recordWhen, recordHead, recordText, verifyText, askPrinter, workPrinter, dataFooter }
