// The ONE model-health object (F-04/F-05/F-23), as served by the engine
// on GET /api/status → model.health (sidecar/src/local_models.js health()).
// The chip, chat errors, the model dialog and Diagnose all read this one
// object, so they cannot tell different stories about which model is
// selected, whether it answers, and who owns port 11434.

export interface ModelHealth {
  state: 'ready' | 'installed-not-running' | 'not-installed' | 'remote' | string
  reachable: boolean
  providerId: string | null
  modelId: string | null
  modelTitle: string | null
  sizeGb: number | null
  owner: 'openlex' | 'ollama' | 'remote' | string
  port11434Owner?: 'openlex' | 'ollama' | null
  reasonCode: string
  reason: { en: string; de: string }
  llmError?: string | null
  checkedAt?: string
}

/** The health object from an /api/status payload, or null when absent. */
export function healthFromStatus(st: unknown): ModelHealth | null {
  const h = (st as { model?: { health?: unknown } } | null)?.model?.health
  return h && typeof h === 'object' ? (h as ModelHealth) : null
}

/** At most one entry may be "in use": the first active entry wins. */
export function singleActive<T extends { active: boolean }>(list: T[]): T[] {
  let seen = false
  return list.map((m) => {
    if (!m.active) return m
    if (seen) return { ...m, active: false }
    seen = true
    return m
  })
}

/** Display name for the selected model (title, else id, else ''). */
export function healthModelName(h: ModelHealth | null): string {
  return h ? h.modelTitle || h.modelId || '' : ''
}

/** One plain Diagnose/chip line: model + size + reason (+ port owner). */
export function healthDetail(h: ModelHealth, lang: 'en' | 'de'): string {
  const name = healthModelName(h)
  const size = h.sizeGb ? ` · ${h.sizeGb} GB` : ''
  const owner = h.owner === 'openlex' ? 'OpenLex (port 11434)' : h.owner === 'ollama' ? 'Ollama (port 11434)' : ''
  const head = name ? `${name}${size}` : ''
  const reason = h.reason?.[lang] || h.reason?.en || h.state
  return [head, reason, owner].filter(Boolean).join(' — ')
}

/** A send fault that means "no AI model is installed on this computer (yet)" — shared with turn.ts friendly(). */
export function isNoLocalModelError(err: unknown): boolean {
  const m = String((err as any)?.message || err || '')
  return /model not installed|no local model installed|local engine unavailable|no AI model is installed/i.test(m)
}

/** A send fault that means "no model answered", as opposed to a key/network/policy fault. */
export function isModelDownError(err: unknown): boolean {
  const m = String((err as any)?.message || err || '')
  return isNoLocalModelError(m) || /model unavailable|not loaded|no model|llama|llm spawn/i.test(m)
}
