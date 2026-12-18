// One bounded stage for the journey harness.
//
// Resolves 'ok' | 'failed' | 'hung' and never hides a rejection as "ok": an
// earlier inline helper logged any error message as ok, so waitForLoadState's
// own 30 s timeout read as "page load: ok" in CI while the window never loaded.
export const stage = async (name, p, ms) => {
  let timer
  const hung = new Promise((resolve) => { timer = setTimeout(() => resolve('__hung__'), ms); timer.unref?.() })
  const r = await Promise.race([p.then((v) => ({ ok: true, v }), (e) => ({ ok: false, v: e })), hung])
  clearTimeout(timer)
  if (r === '__hung__') { console.log(`[harness] ${name}: hung > ${ms} ms`); return 'hung' }
  if (!r.ok) { console.log(`[harness] ${name}: failed: ${String(r.v?.message ?? r.v).split('\n')[0]}`); return 'failed' }
  console.log(`[harness] ${name}: ok${typeof r.v === 'string' ? ` (${r.v})` : ''}`)
  return 'ok'
}
