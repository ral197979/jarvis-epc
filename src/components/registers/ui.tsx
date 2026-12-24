/**
 * Shared building blocks for the EPC lifecycle screens: project picker, tabs,
 * field form, and a table register with create and row actions.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react'
import { StatusBadge } from '../StatusBadge'
import { api, apiList, errorText } from './api'

// ─── Formatting ───────────────────────────────────────────────────────────────

export const money = (n: number | string | null | undefined): string =>
  n == null || n === '' ? '—' : Number(n).toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 })

/** Dates arrive as YYYY-MM-DD or ISO; slicing avoids a timezone shift to the day before. */
export const day = (d: string | null | undefined): string => d ? String(d).slice(0, 10) : '—'

export const label = (s: string): string => {
  const t = s.replace(/_/g, ' ')
  return t.charAt(0).toUpperCase() + t.slice(1)
}

/** A value with what was written about it underneath. */
export const Noted = ({ value, notes }: { value: React.ReactNode; notes: readonly (string | null | undefined | false)[] }) => (
  <>{value}{notes.filter(Boolean).map((n, i) => <div key={i} style={{ fontSize: 11, color: 'var(--jarvis-ts)', whiteSpace: 'pre-line' }}>{n}</div>)}</>
)

// ─── Styles ───────────────────────────────────────────────────────────────────

export const card: React.CSSProperties = {
  background: 'var(--jarvis-bg2)', border: '1px solid var(--jarvis-bd)', borderRadius: 10, padding: 16, marginBottom: 16,
}
export const input: React.CSSProperties = {
  width: '100%', boxSizing: 'border-box', padding: '7px 9px', borderRadius: 6, fontSize: 13,
  border: '1px solid var(--jarvis-bd)', background: 'var(--jarvis-bg)', color: 'var(--jarvis-tx)',
}
export const btn = (kind: 'primary' | 'plain' | 'danger' = 'plain'): React.CSSProperties => ({
  padding: '6px 12px', borderRadius: 6, fontSize: 12, fontWeight: 600, cursor: 'pointer', whiteSpace: 'nowrap',
  border: kind === 'plain' ? '1px solid var(--jarvis-bd)' : 'none',
  background: kind === 'primary' ? 'var(--jarvis-ac)' : kind === 'danger' ? 'var(--jarvis-red)' : 'transparent',
  color: kind === 'plain' ? 'var(--jarvis-tx)' : kind === 'primary' ? '#0a0b0f' : '#fff',
})
const th: React.CSSProperties = { textAlign: 'left', padding: '7px 10px', fontSize: 11, color: 'var(--jarvis-ts)', fontWeight: 600, whiteSpace: 'nowrap' }
const td: React.CSSProperties = { padding: '8px 10px', fontSize: 13, color: 'var(--jarvis-tx)', verticalAlign: 'top' }

export function Notice({ kind, children }: { kind: 'error' | 'info' | 'warn'; children: React.ReactNode }) {
  const color = kind === 'error' ? 'var(--jarvis-red)' : kind === 'warn' ? 'var(--jarvis-amb)' : 'var(--jarvis-ac)'
  return (
    <div role={kind === 'error' ? 'alert' : 'status'} style={{ border: `1px solid ${color}`, borderRadius: 8, padding: '8px 12px', fontSize: 13, color: 'var(--jarvis-tx)', marginBottom: 12 }}>
      {children}
    </div>
  )
}

// ─── Project picker ───────────────────────────────────────────────────────────

export interface Project { id: string; name: string }
const ACTIVE_PROJECT = 'jarvis-active-project'

export function useProject() {
  const [projects, setProjects] = useState<Project[]>([])
  const [projectId, setId] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    apiList<Project>('/projects?limit=100')
      .then(rows => {
        setProjects(rows)
        const saved = localStorage.getItem(ACTIVE_PROJECT)
        setId(saved && rows.some(p => p.id === saved) ? saved : rows[0]?.id ?? '')
      })
      .catch(e => setError(errorText(e)))
      .finally(() => setLoading(false))
  }, [])

  const setProjectId = (id: string) => { setId(id); localStorage.setItem(ACTIVE_PROJECT, id) }
  return { projects, projectId, setProjectId, error, loading }
}

/** Page frame: title, project picker and tabs. Children render only once a project is chosen. */
export function ProjectPage<T extends string>({ title, subtitle, tabs, children }: {
  title: string; subtitle: string
  tabs:  readonly { id: T; label: string }[]
  children: (projectId: string, tab: T) => React.ReactNode
}) {
  const { projects, projectId, setProjectId, error, loading } = useProject()
  const [tab, setTab] = useState<T>(tabs[0]!.id)
  return (
    <div style={{ padding: 24, maxWidth: 1240, margin: '0 auto' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap', marginBottom: 16 }}>
        <div>
          <h1 style={{ fontSize: 20, fontWeight: 700, color: 'var(--jarvis-tx)', margin: 0 }}>{title}</h1>
          <p style={{ fontSize: 13, color: 'var(--jarvis-ts)', margin: '4px 0 0' }}>{subtitle}</p>
        </div>
        <select aria-label="Project" value={projectId} onChange={e => setProjectId(e.target.value)} style={{ ...input, width: 'auto', minWidth: 220 }}>
          {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
      </div>
      {tabs.length > 1 && <Tabs tabs={tabs} value={tab} onChange={setTab} />}
      {error && <Notice kind="error">{error}</Notice>}
      {loading ? <Empty>Loading…</Empty>
        : projectId ? children(projectId, tab)
        : !error && <Empty>No projects yet. Create one in the Setup Wizard, or award a proposal.</Empty>}
    </div>
  )
}

export function Tabs<T extends string>({ tabs, value, onChange }: {
  tabs: readonly { id: T; label: string }[]; value: T; onChange: (t: T) => void
}) {
  return (
    <div role="tablist" style={{ display: 'flex', gap: 4, borderBottom: '1px solid var(--jarvis-bd)', marginBottom: 16, flexWrap: 'wrap' }}>
      {tabs.map(t => (
        <button key={t.id} role="tab" aria-selected={value === t.id} onClick={() => onChange(t.id)} style={{
          padding: '8px 14px', fontSize: 13, fontWeight: 600, cursor: 'pointer', background: 'transparent', border: 'none',
          borderBottom: `2px solid ${value === t.id ? 'var(--jarvis-ac)' : 'transparent'}`,
          color: value === t.id ? 'var(--jarvis-ac)' : 'var(--jarvis-ts)',
        }}>{t.label}</button>
      ))}
    </div>
  )
}

export const Empty = ({ children }: { children: React.ReactNode }) =>
  <div style={{ padding: 32, textAlign: 'center', fontSize: 13, color: 'var(--jarvis-ts)' }}>{children}</div>

// ─── Form ─────────────────────────────────────────────────────────────────────

export interface Field {
  key:       string
  label:     string
  type?:     'text' | 'number' | 'date' | 'datetime-local' | 'textarea' | 'select' | 'checkbox' | 'yesno'
  options?:  readonly { value: string; label: string }[]   // `yesno` supplies its own and can stay unanswered
  required?: boolean
  /** Initial value, as the input holds it. */
  initial?:  string
}

export const opts = (values: readonly string[]) => values.map(v => ({ value: v, label: label(v) }))

const YES_NO = [{ value: 'true', label: 'Yes' }, { value: 'false', label: 'No' }]

/**
 * Blank optional inputs are left out of the body: "not entered" is not the same as
 * zero or "". A field that started with a value and was emptied is sent as null.
 */
export function toBody(fields: readonly Field[], values: Record<string, string>): Record<string, unknown> {
  const body: Record<string, unknown> = {}
  for (const f of fields) {
    const v = values[f.key] ?? ''
    if (f.type === 'checkbox') body[f.key] = v === 'true'
    else if (v.trim() === '') { if (f.initial) body[f.key] = null }
    else if (f.type === 'number') body[f.key] = Number(v)
    else if (f.type === 'yesno') body[f.key] = v === 'true'
    else if (f.type === 'datetime-local') body[f.key] = new Date(v).toISOString()
    else body[f.key] = v.trim()
  }
  return body
}

export function FieldForm({ fields, submitLabel, onSubmit, onCancel, focus }: {
  fields: readonly Field[]; submitLabel: string
  onSubmit: (body: Record<string, unknown>) => Promise<void>
  onCancel?: () => void
  /** Move the keyboard here when the form opens in answer to a button. A bare confirmation starts on Cancel. */
  focus?: boolean
}) {
  // A required choice starts unmade: a test result or a risk rating nobody picked must not be saved as the first option.
  const initial = () => Object.fromEntries(fields.map(f => [f.key, f.initial ?? '']))
  const [values, setValues] = useState<Record<string, string>>(initial)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const set = (k: string, v: string) => setValues(s => ({ ...s, [k]: v }))
  const form = useRef<HTMLFormElement>(null)
  useEffect(() => {
    if (focus) (form.current?.querySelector<HTMLElement>('input, select, textarea') ?? form.current?.querySelector<HTMLElement>('button[type=button]'))?.focus()
  }, [focus])

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    // The browser reports text it cannot read, such as 1,250,000, as an empty value. Saving that would drop it silently.
    const unread = fields.find(f => form.current?.querySelector<HTMLInputElement>(`[name="${f.key}"]`)?.validity.badInput)
    if (unread) { setError(`${unread.label} is not a valid ${unread.type === 'number' ? 'number. Use digits only' : 'date'}.`); return }
    const missing = fields.filter(f => f.required && f.type !== 'checkbox' && !(values[f.key] ?? '').trim())
    if (missing.length) { setError(`Still needed: ${missing.map(f => f.label).join(', ')}`); return }
    setBusy(true); setError('')
    try { await onSubmit(toBody(fields, values)); setValues(initial()) }
    catch (err) { setError(errorText(err)) }
    finally { setBusy(false) }
  }

  return (
    <form ref={form} onSubmit={submit} noValidate style={{ marginBottom: 12 }}>
      {error && <Notice kind="error">{error}</Notice>}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(200px, 1fr))', gap: 10, marginBottom: 10 }}>
        {fields.map(f => (
          <label key={f.key} style={{ fontSize: 11, color: 'var(--jarvis-ts)', gridColumn: f.type === 'textarea' ? '1 / -1' : undefined }}>
            {f.label}{f.required && ' *'}
            {f.type === 'select' || f.type === 'yesno' ? (
              <select value={values[f.key]} onChange={e => set(f.key, e.target.value)} style={{ ...input, marginTop: 3 }}>
                {(!f.required || !values[f.key]) && <option value="">{!f.required ? '—' : f.type === 'yesno' || f.options?.length ? 'Choose…' : 'None available'}</option>}
                {(f.type === 'yesno' ? YES_NO : f.options)?.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
            ) : f.type === 'textarea' ? (
              <textarea rows={2} value={values[f.key]} onChange={e => set(f.key, e.target.value)} style={{ ...input, marginTop: 3, resize: 'vertical', fontFamily: 'inherit' }} />
            ) : f.type === 'checkbox' ? (
              <input type="checkbox" checked={values[f.key] === 'true'} onChange={e => set(f.key, String(e.target.checked))} style={{ display: 'block', marginTop: 8 }} />
            ) : (
              <input name={f.key} type={f.type ?? 'text'} step={f.type === 'number' ? 'any' : undefined} value={values[f.key]} onChange={e => set(f.key, e.target.value)} style={{ ...input, marginTop: 3 }} />
            )}
          </label>
        ))}
      </div>
      <div style={{ display: 'flex', gap: 8 }}>
        <button type="submit" disabled={busy} style={btn('primary')}>{busy ? 'Saving…' : submitLabel}</button>
        {onCancel && <button type="button" onClick={onCancel} style={btn()}>Cancel</button>}
      </div>
    </form>
  )
}

// ─── Table ────────────────────────────────────────────────────────────────────

export interface Column<R> { header: string; cell: (row: R) => React.ReactNode }

// The unnamed column holds a row's buttons. It stays in view when a wide table scrolls sideways.
const pinned: React.CSSProperties = { position: 'sticky', right: 0, background: card.background }
const picked = 'color-mix(in srgb, var(--jarvis-ac) 10%, var(--jarvis-bg2))'
// Dates and numbers stay on one line.
const short = (v: React.ReactNode): boolean => typeof v === 'string' && v.length <= 14

export function Table<R extends { id: string }>({ rows, columns, onRow, selectedId }: {
  rows: readonly R[]; columns: readonly Column<R>[]; onRow?: (r: R) => void; selectedId?: string
}) {
  return (
    <div style={{ overflowX: 'auto' }}>
      <table style={{ width: '100%', borderCollapse: 'collapse' }}>
        <thead><tr style={{ borderBottom: '1px solid var(--jarvis-bd)' }}>{columns.map(c => <th key={c.header} style={c.header ? th : { ...th, ...pinned }}>{c.header}</th>)}</tr></thead>
        <tbody>
          {rows.map(r => (
            <tr key={r.id} onClick={onRow ? () => onRow(r) : undefined} tabIndex={onRow ? 0 : undefined} aria-current={r.id === selectedId || undefined}
              onKeyDown={onRow ? e => { if (e.key === 'Enter' && e.target === e.currentTarget) onRow(r) } : undefined}
              style={{ borderBottom: '1px solid var(--jarvis-bd)', cursor: onRow ? 'pointer' : undefined, background: r.id === selectedId ? picked : undefined }}>
              {columns.map(c => {
                const v = c.cell(r)
                return <td key={c.header} style={c.header ? { ...td, whiteSpace: short(v) ? 'nowrap' : undefined } : { ...td, ...pinned, ...(r.id === selectedId && { background: picked }) }}>{v}</td>
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

export const Status = ({ value }: { value: string }) => <StatusBadge status={value.replace(/_/g, '-')} />

// ─── Register: list + create + row actions ────────────────────────────────────

export interface RowAction<R> {
  label:   string
  show:    (row: R) => boolean
  path:    (row: R) => string
  method?: 'POST' | 'PATCH' | 'DELETE'
  body?:   Record<string, unknown>
  /** When given, the action opens this form and sends its values. */
  fields?: (row: R) => readonly Field[]
  danger?: boolean
}

export function useList<R>(path: string, rowsKey?: string) {
  const [rows, setRows] = useState<R[]>([])
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const reload = useCallback(async () => {
    try { setRows(await apiList<R>(path, rowsKey)); setError('') }
    catch (e) { setRows([]); setError(errorText(e)) }
    finally { setLoading(false) }
  }, [path, rowsKey])
  useEffect(() => { setLoading(true); void reload() }, [reload])
  return { rows, error, loading, reload }
}

export function Register<R extends { id: string }>({ path, rowsKey, createPath = path, createBody, title, noun, fields, columns, actions = [], empty, onRow, selectedId, onChanged }: {
  path:     string
  /** Where the rows sit in the response, when not in `data`. */
  rowsKey?: string
  createPath?: string
  /** Sent with every new record, such as the project it belongs to. */
  createBody?: Record<string, unknown>
  title:    string
  /** Leave both out for a register nothing is added to by hand. */
  noun?:    string
  fields?:  readonly Field[]
  columns:  readonly Column<R>[]
  actions?: readonly RowAction<R>[]
  empty:    string
  onRow?:   (r: R) => void
  selectedId?: string
  onChanged?: () => void
}) {
  const { rows, error, loading, reload } = useList<R>(path, rowsKey)
  const [adding, setAdding] = useState(false)
  const [acting, setActing] = useState<{ row: R; action: RowAction<R> } | null>(null)
  const [actionError, setActionError] = useState('')
  const [busy, setBusy] = useState(false)

  const refresh = async () => { await reload(); onChanged?.() }
  const send = async (row: R, a: RowAction<R>, body?: Record<string, unknown>) => {
    await api(a.path(row), { method: a.method ?? 'POST', body: { ...a.body, ...body } })
    setActing(null); await refresh()
  }
  const click = async (row: R, a: RowAction<R>) => {
    setActionError('')
    if (a.fields) { setActing({ row, action: a }); return }
    setBusy(true)
    try { await send(row, a) } catch (e) { setActionError(errorText(e)) } finally { setBusy(false) }
  }

  const all: Column<R>[] = actions.length ? [...columns, {
    header: '',
    cell: r => (
      <span style={{ display: 'flex', gap: 6, justifyContent: 'flex-end', flexWrap: 'wrap' }} onClick={e => e.stopPropagation()}>
        {actions.filter(a => a.show(r)).map(a => (
          <button key={a.label} type="button" disabled={busy} onClick={() => void click(r, a)} style={{ ...btn(a.danger ? 'danger' : 'plain'), padding: '3px 9px', fontSize: 11 }}>{a.label}</button>
        ))}
      </span>
    ),
  }] : [...columns]

  return (
    <section style={card} aria-label={title}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
        <h2 style={{ fontSize: 15, fontWeight: 700, color: 'var(--jarvis-tx)', margin: 0 }}>{title}</h2>
        {fields && !adding && <button type="button" onClick={() => setAdding(true)} style={btn('primary')}>Add {noun}</button>}
      </div>
      {fields && adding && (
        <FieldForm focus fields={fields} submitLabel={`Add ${noun}`} onCancel={() => setAdding(false)}
          onSubmit={async body => { await api(createPath, { method: 'POST', body: { ...createBody, ...body } }); setAdding(false); await refresh() }} />
      )}
      {acting && (
        <div style={{ borderTop: '1px solid var(--jarvis-bd)', paddingTop: 12 }}>
          <h3 style={{ fontSize: 13, margin: '0 0 8px', color: 'var(--jarvis-tx)' }}>{acting.action.label}: {columns[0]!.cell(acting.row)}</h3>
          <FieldForm focus key={`${acting.row.id}-${acting.action.label}`} fields={acting.action.fields!(acting.row)} submitLabel={acting.action.label}
            onCancel={() => setActing(null)} onSubmit={body => send(acting.row, acting.action, body)} />
        </div>
      )}
      {(error || actionError) && <Notice kind="error">{error || actionError}</Notice>}
      {loading ? <Empty>Loading…</Empty>
        : rows.length ? <Table rows={rows} columns={all} onRow={onRow} selectedId={selectedId} />
        : !error && <Empty>{empty}</Empty>}
    </section>
  )
}
