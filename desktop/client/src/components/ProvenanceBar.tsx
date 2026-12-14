import { useEffect, useState } from 'react'
import { useLocation } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { ShieldCheck } from 'lucide-react'
import { engine } from '../lib/commands'

/**
 * Persistent shell-level data-path statement (DESIGN-RESEARCH T5-3, item38).
 * Reuses existing settings/policy vocabulary — no new claims. Visible on every
 * screen because Layout renders it above the routed content.
 */
export default function ProvenanceBar() {
  const { t, i18n } = useTranslation()
  const { pathname } = useLocation()
  const lang = /^de/i.test(i18n.language || '') ? 'de' : 'en'
  const [line, setLine] = useState('')

  useEffect(() => {
    let alive = true
    const run = async () => {
      const e = engine()
      if (!e) { if (alive) setLine(''); return }
      const [pol, pv] = await Promise.all([
        e.call('GET', '/api/policy').catch(() => null),
        e.call('GET', '/api/providers').catch(() => null),
      ])
      if (!alive) return
      const rule = pol?.default || { mode: 'local-only' }
      const localOnly = rule.mode === 'local-only'
      const services = (rule.providers || []).length
      const names = rule.redact ? t('settings.sum.names', 'names and numbers hidden') : ''
      const eu = (rule.regions || []).includes('eu') ? 'EU' : ''
      const extras = [names, eu].filter(Boolean).join(' · ')
      const where = localOnly
        ? t('data.nowLocal', 'Client data now stays on this computer.')
        : t('settings.sum.services', '{{n}} services allowed', { n: services }) + (extras ? ` · ${extras}` : '')
      const ai = pv?.display ? (pv.display[lang] || pv.display.en || '') : ''
      const bits = [where]
      if (ai) bits.push(ai)
      setLine(bits.join(' · '))
    }
    run()
    return () => { alive = false }
  }, [pathname, lang, t])

  return (
    <div
      data-testid="provenance-bar"
      role="status"
      aria-label={t('data.title', 'Where client data may go')}
      className="flex items-center gap-2 px-4 py-1.5 border-b border-tobacco/70 bg-deep-brown/60 text-xs text-antique min-w-0"
    >
      <ShieldCheck size={14} className="flex-shrink-0 text-accent/80" aria-hidden="true" />
      <span className="truncate">
        <span className="text-cream/80">{t('data.title', 'Where client data may go')}:</span>{' '}
        <span data-testid="provenance-bar-text">{line || t('common.loading', 'Loading…')}</span>
      </span>
    </div>
  )
}
