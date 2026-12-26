// Review grid (Phase 7.1): rows are the matter's documents, columns are
// questions, every cell an answer with a verbatim quote from its document.
// Runs in the shared OpenLex engine (sidecar/src/grid.js) under the
// matter's data policy; the same grids are reachable from the CLI and API.
import { useLocation, useNavigate } from 'react-router-dom'
import { useCallback, useEffect, useState } from 'react'
import { Table2, Play, RotateCcw, Download, Plus, Trash2, Lock, Unlock, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'

interface Engine {
  call: (method: string, path: string, body?: unknown) => Promise<any>
  stream: (path: string, body: unknown, onEvent: (ev: any) => void) => Promise<unknown>
}
const engine = (): Engine | null => (typeof window !== 'undefined' && (window as any).lexvault?.engine) || null

type ColType = 'text' | 'yesno' | 'choice' | 'date' | 'number'
interface Column { id?: string; label: string; prompt: string; type: ColType; options?: string[]; dependsOn?: string[] }
interface Cell { value: string; quote: string; location: string; status: string; locked?: boolean; note?: string }
interface View { id: string; title: string; columns: Column[]; rows: { document: string; name: string; cells: (Cell | null)[] }[] }

const card = 'p-4 bg-leather rounded-card border border-tobacco'
const input = 'w-full bg-transparent border border-tobacco rounded px-2 py-1.5 text-cream text-sm'
const btn = 'inline-flex items-center gap-1.5 px-3 py-1.5 rounded bg-accent text-obsidian text-sm disabled:opacity-50'
const ghost = 'inline-flex items-center gap-1.5 px-3 py-1.5 rounded border border-tobacco text-cream text-sm hover:bg-deep-brown disabled:opacity-50'

const STATUS_CLS: Record<string, string> = {
  ok: 'text-cream',
  edited: 'text-cream',
  unverified: 'text-amber-400',
  invalid: 'text-amber-400',
  not_found: 'text-antique',
  error: 'text-red-400',
}
const STATUS_KEY: Record<string, string> = {
  ok: '',
  edited: 'grid.statusEdited',
  unverified: 'grid.statusUnverified',
  invalid: 'grid.statusInvalid',
  not_found: '',
  error: 'grid.statusError',
}

const slug = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^\w]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40)

export default function Grid() {
  const { t } = useTranslation()
  const e = engine()
  const navigate = useNavigate()
  const statusLabel = (status: string) => {
    const k = STATUS_KEY[status]
    if (!k) return status === 'not_found' ? '—' : ''
    return t(k)
  }
  const statusCls = (status: string) => STATUS_CLS[status] || 'text-antique'
  const PRESETS: Record<string, { title: string; columns: Column[] }> = {
    nda: {
      title: t('grid.presetNda'),
      columns: [
        { label: t('grid.colParties'), prompt: t('grid.qParties'), type: 'text' },
        { label: t('grid.colMutual'), prompt: t('grid.qMutual'), type: 'yesno' },
        { label: t('grid.colTerm'), prompt: t('grid.qTerm'), type: 'text' },
        { label: t('grid.colGoverningLaw'), prompt: t('grid.qGoverningLaw'), type: 'text' },
        { label: t('grid.colNonSolicit'), prompt: t('grid.qNonSolicit'), type: 'yesno' },
      ],
    },
    dd: {
      title: t('grid.presetDd'),
      columns: [
        { label: t('grid.colContractType'), prompt: t('grid.qContractType'), type: 'choice', options: [t('grid.optSupply'), t('grid.optServices'), t('grid.optLicense'), t('grid.optLease'), t('grid.optEmployment'), t('grid.optLoan'), t('grid.optOther')] },
        { label: t('grid.colSigned'), prompt: t('grid.qSigned'), type: 'date' },
        { label: t('grid.colChangeOfControl'), prompt: t('grid.qChangeOfControl'), type: 'yesno' },
        { label: t('grid.colCocConsequence'), prompt: t('grid.qCocConsequence'), type: 'text', dependsOn: ['change_of_control'] },
        { label: t('grid.colAssignment'), prompt: t('grid.qAssignment'), type: 'text' },
        { label: t('grid.colLiabilityCap'), prompt: t('grid.qLiabilityCap'), type: 'number' },
        { label: t('grid.colTermination'), prompt: t('grid.qTermination'), type: 'text' },
        { label: t('grid.colExclusivity'), prompt: t('grid.qExclusivity'), type: 'yesno' },
      ],
    },
    lease: {
      title: t('grid.presetLease'),
      columns: [
        { label: t('grid.colPremises'), prompt: t('grid.qPremises'), type: 'text' },
        { label: t('grid.colStart'), prompt: t('grid.qStart'), type: 'date' },
        { label: t('grid.colFixedTerm'), prompt: t('grid.qFixedTerm'), type: 'yesno' },
        { label: t('grid.colRent'), prompt: t('grid.qRent'), type: 'number' },
        { label: t('grid.colIndexation'), prompt: t('grid.qIndexation'), type: 'text' },
        { label: t('grid.colBreakOption'), prompt: t('grid.qBreakOption'), type: 'text' },
      ],
    },
  }
  const [matter, setMatter] = useState('')
  const [grids, setGrids] = useState<any[]>([])
  const [view, setView] = useState<View | null>(null)
  const [title, setTitle] = useState('')
  const [cols, setCols] = useState<Column[]>([])
  const [editing, setEditing] = useState(false)
  const [sel, setSel] = useState<{ r: number; c: number } | null>(null)
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')

  const loadList = useCallback(async () => {
    if (!e) return
    const mt = await (window as any).lexvault.matters.list()
    const m = mt.active || ''
    setMatter(m)
    const r = await e.call('GET', `/api/grids?matterId=${encodeURIComponent(m)}`)
    setGrids(r.grids)
  }, [e])
  useEffect(() => { loadList().catch((err) => setMsg(String(err.message || err))) }, [loadList])
  // Opened from a due-diligence card: show that grid.
  const location = useLocation()
  useEffect(() => {
    const id = (location.state as { gridId?: string } | null)?.gridId
    if (id && e) e.call('GET', `/api/grids/view?id=${encodeURIComponent(id)}`).then(setView).catch(() => {})
  }, [location.state, e])

  const open = async (id: string) => {
    if (!e) return
    setSel(null); setEditing(false)
    setView(await e.call('GET', `/api/grids/view?id=${encodeURIComponent(id)}`))
  }

  if (!e) return <div className="p-8 text-antique">{t('grid.desktopOnly')}</div>

  const startNew = (preset?: string) => {
    const p = preset ? PRESETS[preset] : null
    setView(null); setSel(null); setEditing(true)
    setTitle(p?.title || t('grid.title'))
    setCols(p ? p.columns.map((c) => ({ ...c, id: slug(c.label) })) : [{ label: '', prompt: '', type: 'text' }])
  }
  const editColumns = () => {
    if (!view) return
    setTitle(view.title); setCols(view.columns.map((c) => ({ ...c }))); setEditing(true)
  }
  const saveColumns = async () => {
    const clean = cols.filter((c) => c.prompt.trim() || c.label.trim()).map((c) => ({ ...c, id: c.id || slug(c.label || c.prompt) }))
    try {
      if (view) {
        const v = await e.call('POST', '/api/grids/update', { id: view.id, patch: { title, columns: clean } })
        setView(v)
      } else {
        if (!matter) { setMsg(t('grid.pickMatter')); return }
        const v = await e.call('POST', '/api/grids', { matterId: matter, title, columns: clean })
        setView(v)
        setMsg(t('grid.created', { count: v.rows.length }))
      }
      setEditing(false)
      await loadList()
    } catch (err: any) { setMsg(err.message) }
  }

  const run = async (force = false) => {
    if (!view) return
    setBusy(true); setMsg(t('grid.starting'))
    try {
      await e.stream('/api/grids/run', { id: view.id, force }, (ev) => {
        if (ev.type === 'progress' && ev.step === 'cell') {
          setView((v) => {
            if (!v) return v
            const r = v.rows.findIndex((x) => x.name === ev.document)
            const c = v.columns.findIndex((x) => x.id === ev.column)
            if (r < 0 || c < 0) return v
            const rows = v.rows.map((row, i) => (i !== r ? row : { ...row, cells: row.cells.map((cell, j) => (j !== c ? cell : { ...(cell || { quote: '', location: '' }), value: ev.value, status: ev.status } as Cell)) }))
            return { ...v, rows }
          })
          setMsg(`${ev.document} · ${ev.column}`)
        } else if (ev.type === 'error') setMsg(ev.message)
        else if (ev.type === 'done') {
          const s = ev.stats || {}
          setMsg(t('grid.runSummary', { cells: s.cells, ok: s.ok || 0, unverified: s.unverified || 0, invalid: s.invalid || 0, notFound: s.not_found || 0 }) + (s.errors?.length ? ` · ${t('grid.runErrors', { count: s.errors.length })}` : ''))
        }
      })
      await open(view.id)
    } catch (err: any) { setMsg(err.message) }
    setBusy(false)
  }

  const exportGrid = async () => {
    if (!view) return
    try { const r = await e.call('POST', '/api/grids/export', { id: view.id }); setMsg(t('grid.saved', { files: r.files.join(' · ') })) } catch (err: any) { setMsg(err.message) }
  }
  const remove = async () => {
    if (!view || !confirm(t('grid.deleteConfirm', { title: view.title }))) return
    await e.call('POST', '/api/grids/delete', { id: view.id })
    setView(null); await loadList()
  }

  const selected = view && sel ? { row: view.rows[sel.r], col: view.columns[sel.c], cell: view.rows[sel.r].cells[sel.c] } : null
  const saveCell = async (patch: { value?: string; locked?: boolean }) => {
    if (!view || !selected) return
    await e.call('POST', '/api/grids/cell', { id: view.id, document: selected.row.document, column: selected.col.id, ...patch })
    await open(view.id)
    setSel(sel)
  }

  return (
    <div className="flex gap-4 p-6 h-full">
      <aside className="w-60 shrink-0 space-y-3">
        <h1 className="flex items-center gap-2 font-serif text-2xl text-parchment"><Table2 size={20} /> {t('grid.title')}</h1>
        <p className="text-xs text-antique">{t('grid.description')}</p>
        <div className="flex flex-wrap gap-1.5">
          <button className={ghost} onClick={() => startNew()}><Plus size={14} /> {t('grid.new')}</button>
          {Object.entries(PRESETS).map(([k, p]) => <button key={k} className={ghost} onClick={() => startNew(k)}>{p.title}</button>)}
        </div>
        <ul className="space-y-1">
          {grids.map((g) => (
            <li key={g.id}>
              <button onClick={() => open(g.id)} className={`w-full text-left px-2 py-1.5 rounded text-sm ${view?.id === g.id ? 'bg-deep-brown text-parchment' : 'text-cream hover:bg-deep-brown'}`}>
                {g.title}<span className="block text-xs text-antique">{g.documents} docs × {g.columns} {t('grid.columns').toLowerCase()}</span>
              </button>
            </li>
          ))}
          {!grids.length && <li className="text-xs text-antique">{t('grid.noGrids')}</li>}
        </ul>
      </aside>

      <main className="flex-1 min-w-0 space-y-3">
        {msg && <div className="text-sm text-antique">{msg}</div>}

        {editing && (
          <div className={card + ' space-y-2'}>
            <input className={input} value={title} onChange={(ev) => setTitle(ev.target.value)} placeholder={t('grid.gridTitle')} />
            {cols.map((c, i) => {
              const set = (patch: Partial<Column>) => setCols(cols.map((x, j) => (j === i ? { ...x, ...patch } : x)))
              const others = cols.filter((x, j) => j !== i && (x.id || x.label)).map((x) => x.id || slug(x.label))
              return (
                <div key={i} className="grid grid-cols-12 gap-2 items-start">
                  <input className={input + ' col-span-2'} value={c.label} onChange={(ev) => set({ label: ev.target.value })} placeholder={t('grid.column')} />
                  <input className={input + ' col-span-5'} value={c.prompt} onChange={(ev) => set({ prompt: ev.target.value })} placeholder={t('grid.question')} />
                  <select className={input + ' col-span-2'} value={c.type} onChange={(ev) => set({ type: ev.target.value as ColType })}>
                    <option value="text">{t('grid.typeText')}</option><option value="yesno">{t('grid.typeYesNo')}</option><option value="choice">{t('grid.typeChoice')}</option><option value="date">{t('grid.typeDate')}</option><option value="number">{t('grid.typeNumber')}</option>
                  </select>
                  {c.type === 'choice'
                    ? <input className={input + ' col-span-2'} value={(c.options || []).join(', ')} onChange={(ev) => set({ options: ev.target.value.split(',').map((o) => o.trim()).filter(Boolean) })} placeholder={t('grid.optionsPlaceholder')} />
                    : <select className={input + ' col-span-2'} value={c.dependsOn?.[0] || ''} onChange={(ev) => set({ dependsOn: ev.target.value ? [ev.target.value] : undefined })} title={t('grid.noDependency')}>
                        <option value="">{t('grid.noDependency')}</option>
                        {others.map((o) => <option key={o} value={o}>{t('grid.uses', { id: o })}</option>)}
                      </select>}
                  <button className={ghost + ' col-span-1 justify-center'} onClick={() => setCols(cols.filter((_, j) => j !== i))} title={t('grid.removeColumn')}><X size={14} /></button>
                </div>
              )
            })}
            <div className="flex gap-2">
              <button className={ghost} onClick={() => setCols([...cols, { label: '', prompt: '', type: 'text' }])}><Plus size={14} /> {t('grid.column')}</button>
              <button className={btn} onClick={saveColumns}>{view ? t('grid.saveColumns') : t('grid.createGrid')}</button>
              <button className={ghost} onClick={() => setEditing(false)}>{t('grid.cancel')}</button>
            </div>
          </div>
        )}

        {view && !editing && (
          <>
            <div className="flex items-center gap-2 flex-wrap">
              <h2 className="font-serif text-xl text-parchment mr-auto">{view.title}</h2>
              <button className={btn} disabled={busy || !view.rows.length} onClick={() => run(false)}><Play size={14} /> {t('grid.run')}</button>
              <button className={ghost} disabled={busy || !view.rows.length} onClick={() => run(true)} title={t('grid.rerunAllTitle')}><RotateCcw size={14} /> {t('grid.rerunAll')}</button>
              <button className={ghost} disabled={busy} onClick={editColumns}>{t('grid.columns')}</button>
              <button className={ghost} disabled={busy} onClick={exportGrid}><Download size={14} /> {t('grid.excel')}</button>
              <button className={ghost} disabled={busy} onClick={remove}><Trash2 size={14} /></button>
            </div>
            {!view.rows.length && (
              <div className="rounded-card border border-tobacco bg-deep-brown/40 p-4 text-sm text-antique flex items-center justify-between gap-3">
                <span>Keine Dokumente – fügen Sie welche hinzu.</span>
                <button type="button" className={ghost} onClick={() => navigate('/saved')}>Dokument hinzufügen</button>
              </div>
            )}
            <div className="overflow-auto border border-tobacco rounded-card max-h-[70vh]">
              <table className="text-sm border-collapse min-w-full">
                <thead className="sticky top-0 bg-leather">
                  <tr>
                    <th className="text-left p-2 border-b border-tobacco text-parchment font-medium sticky left-0 bg-leather">{t('grid.document')}</th>
                    {view.columns.map((c) => <th key={c.id} className="text-left p-2 border-b border-tobacco text-parchment font-medium min-w-[160px]" title={c.prompt}>{c.label}</th>)}
                  </tr>
                </thead>
                <tbody>
                  {view.rows.map((row, r) => (
                    <tr key={row.document} className="align-top">
                      <td className="p-2 border-b border-tobacco text-cream sticky left-0 bg-obsidian max-w-[220px] truncate" title={row.document}>{row.name}</td>
                      {row.cells.map((cell, c) => {
                        const cellStatus = cell?.status || ''
                        const stLabel = statusLabel(cellStatus)
                        const stCls = statusCls(cellStatus)
                        const isSel = sel?.r === r && sel?.c === c
                        return (
                          <td key={c} onClick={() => { setSel({ r, c }); setDraft(cell?.value || '') }}
                            className={`p-2 border-b border-l border-tobacco cursor-pointer ${isSel ? 'bg-deep-brown' : 'hover:bg-deep-brown/50'}`}>
                            {!cell ? <span className="text-antique">·</span> : cell.status === 'not_found' ? <span className="text-antique">—</span> : (
                              <span className={stCls}>
                                {cell.locked && <Lock size={11} className="inline mr-1 -mt-0.5" />}
                                {cell.value}
                                {stLabel && <span className="ml-1 text-xs">[{stLabel}]</span>}
                              </span>
                            )}
                          </td>
                        )
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}

        {!view && !editing && <div className="text-antique text-sm">{t('grid.openHint')}</div>}
      </main>

      {selected && !editing && (
        <aside className={card + ' w-80 shrink-0 space-y-2 self-start'}>
          <div className="flex items-start justify-between gap-2">
            <div>
              <div className="text-parchment font-medium">{selected.col.label}</div>
              <div className="text-xs text-antique">{selected.row.name}</div>
            </div>
            <button className="text-antique" onClick={() => setSel(null)}><X size={16} /></button>
          </div>
          <div className="text-xs text-antique">{selected.col.prompt}</div>
          {selected.cell?.quote && (
            <blockquote className="border-l-2 border-accent pl-2 text-sm text-cream italic">“{selected.cell.quote}”{selected.cell.location && <span className="not-italic text-antique"> — {selected.cell.location}</span>}</blockquote>
          )}
          {selected.cell?.status === 'unverified' && <div className="text-xs text-amber-400">{t('grid.quoteMissing')}</div>}
          {selected.cell?.note && <div className="text-xs text-amber-400">{selected.cell.note}</div>}
          <textarea className={input + ' min-h-[70px]'} value={draft} onChange={(ev) => setDraft(ev.target.value)} />
          <div className="flex gap-2">
            <button className={btn} onClick={() => saveCell({ value: draft })}>{t('grid.saveLocks')}</button>
            <button className={ghost} onClick={() => saveCell({ locked: !selected.cell?.locked })}>
              {selected.cell?.locked ? <><Unlock size={14} /> {t('grid.unlock')}</> : <><Lock size={14} /> {t('grid.lock')}</>}
            </button>
          </div>
        </aside>
      )}
    </div>
  )
}
