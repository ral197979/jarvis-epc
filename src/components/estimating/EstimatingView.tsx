/**
 * Estimating: priced line items with contingency, approved before a bid is
 * awarded. The approved estimate becomes the project budget.
 *
 * API: /estimates · /estimates/:id · /estimates/:id/lines(/:lineId) · /estimates/:id/approve
 */
import React, { useCallback, useEffect, useState } from 'react'
import { api, errorText } from '../registers/api'
import { Empty, FieldForm, Notice, Register, Status, Table, btn, card, day, money, type Field } from '../registers/ui'

interface Estimate { id: string; name: string; status: string; total_cost: string; created_at: string }
interface Line {
  id: string; csi_section: string | null; description: string; quantity: string; unit: string
  extended_material: string; extended_labor: string; extended_equipment: string; line_total: string
}
interface Detail {
  estimate: Estimate & { contingency_pct: string; contingency_amount: string; subtotal_material: string; subtotal_labor: string; subtotal_equipment: string; subtotal_cost: string }
  lines: Line[]
}

const LINE_FIELDS: Field[] = [
  { key: 'description', label: 'Description', required: true },
  { key: 'csi_section', label: 'Cost code' },
  { key: 'quantity', label: 'Quantity', type: 'number', required: true },
  { key: 'unit', label: 'Unit', required: true },
  { key: 'unit_material', label: 'Material per unit ($)', type: 'number' },
  { key: 'unit_labor', label: 'Labor per unit ($)', type: 'number' },
  { key: 'unit_equipment', label: 'Equipment per unit ($)', type: 'number' },
]

function EstimateDetail({ id, onChanged }: { id: string; onChanged: () => void }) {
  const [data, setData] = useState<Detail | null>(null)
  const [error, setError] = useState('')
  const [form, setForm] = useState<'line' | 'details' | null>(null)
  const [busy, setBusy] = useState(false)
  const load = useCallback(async () => {
    try { setData(await api<Detail>(`/estimates/${id}`)); setError('') } catch (e) { setError(errorText(e)) }
  }, [id])
  useEffect(() => { void load() }, [load])

  if (!data) return <section style={card}>{error ? <Notice kind="error">{error}</Notice> : <Empty>Loading…</Empty>}</section>
  const e = data.estimate, open = e.status !== 'approved'
  const act = async (path: string, method: 'POST' | 'DELETE') => {
    setBusy(true)
    try { await api(path, { method, body: {} }); await load(); onChanged() } catch (err) { setError(errorText(err)) } finally { setBusy(false) }
  }

  return (
    <section style={card} aria-label={`Estimate ${e.name}`}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 10 }}>
        <h2 style={{ fontSize: 15, fontWeight: 700, color: 'var(--jarvis-tx)', margin: 0 }}>{e.name} <Status value={e.status} /></h2>
        {open && (
          <span style={{ display: 'flex', gap: 6 }}>
            {form !== 'details' && <button type="button" style={btn()} onClick={() => setForm('details')}>Edit name and contingency</button>}
            {form !== 'line' && <button type="button" style={btn()} onClick={() => setForm('line')}>Add line</button>}
            {Number(e.total_cost) > 0 && <button type="button" disabled={busy} style={btn('primary')} onClick={() => void act(`/estimates/${id}/approve`, 'POST')}>Approve estimate</button>}
          </span>
        )}
      </div>
      {error && <Notice kind="error">{error}</Notice>}
      {!open && <Notice kind="info">Approved, so its lines are fixed. Link it to a proposal and it becomes the project budget when the bid is awarded.</Notice>}
      {form === 'details' && open && (
        <FieldForm focus submitLabel="Save" onCancel={() => setForm(null)}
          fields={[{ key: 'name', label: 'Name', required: true, initial: e.name }, { key: 'contingency_pct', label: 'Contingency (%)', type: 'number', required: true, initial: String(Number(e.contingency_pct)) }]}
          onSubmit={async body => { await api(`/estimates/${id}`, { method: 'PATCH', body }); setForm(null); await load(); onChanged() }} />
      )}
      {form === 'line' && open && (
        <FieldForm focus fields={LINE_FIELDS} submitLabel="Add line" onCancel={() => setForm(null)}
          onSubmit={async body => {
            await api(`/estimates/${id}/lines`, { method: 'POST', body: { lines: [{ unit_material: 0, unit_labor: 0, unit_equipment: 0, ...body }] } })
            await load(); onChanged()
          }} />
      )}
      {data.lines.length ? (
        <Table rows={data.lines} columns={[
          { header: 'Cost code', cell: l => l.csi_section ?? '—' },
          { header: 'Description', cell: l => l.description },
          { header: 'Quantity', cell: l => `${Number(l.quantity).toLocaleString('en-US')} ${l.unit}` },
          { header: 'Material', cell: l => money(l.extended_material) },
          { header: 'Labor', cell: l => money(l.extended_labor) },
          { header: 'Equipment', cell: l => money(l.extended_equipment) },
          { header: 'Total', cell: l => <strong>{money(l.line_total)}</strong> },
          { header: '', cell: l => open && <button type="button" aria-label={`Remove ${l.description}`} disabled={busy} style={{ ...btn(), border: 'none', padding: '0 6px' }} onClick={() => void act(`/estimates/${id}/lines/${l.id}`, 'DELETE')}>✕</button> },
        ]} />
      ) : <Empty>No lines yet. Add quantities with their material, labor and equipment rates.</Empty>}
      <dl style={{ display: 'grid', gridTemplateColumns: 'auto auto', gap: '4px 24px', justifyContent: 'end', fontSize: 13, color: 'var(--jarvis-tx)', margin: '12px 0 0' }}>
        {([['Material', e.subtotal_material], ['Labor', e.subtotal_labor], ['Equipment', e.subtotal_equipment], [`Contingency (${Number(e.contingency_pct)}%)`, e.contingency_amount], ['Total cost', e.total_cost]] as const).map(([k, v]) => (
          <React.Fragment key={k}><dt style={{ color: 'var(--jarvis-ts)' }}>{k}</dt><dd style={{ margin: 0, textAlign: 'right', fontWeight: k === 'Total cost' ? 700 : 400 }}>{money(v)}</dd></React.Fragment>
        ))}
      </dl>
    </section>
  )
}

export default function EstimatingView() {
  const [selected, setSelected] = useState('')
  const [version, setVersion] = useState(0)
  return (
    <div style={{ padding: 24, maxWidth: 1240, margin: '0 auto' }}>
      <h1 style={{ fontSize: 20, fontWeight: 700, color: 'var(--jarvis-tx)', margin: 0 }}>Estimating</h1>
      <p style={{ fontSize: 13, color: 'var(--jarvis-ts)', margin: '4px 0 16px' }}>Cost estimates for bids. An approved estimate becomes the budget of the project it wins.</p>
      <Register<Estimate>
        key={version} path="/estimates" title="Estimates" noun="estimate" empty="No estimates yet. Add one for each bid you are pricing."
        fields={[
          { key: 'name', label: 'Name', required: true },
          { key: 'contingency_pct', label: 'Contingency (%)', type: 'number', initial: '10', required: true },
          { key: 'region', label: 'Region' },
          { key: 'description', label: 'Basis of estimate', type: 'textarea' },
        ]}
        onRow={e => setSelected(e.id)} selectedId={selected}
        columns={[
          { header: 'Name', cell: e => e.name },
          { header: 'Total cost', cell: e => money(e.total_cost) },
          { header: 'Created', cell: e => day(e.created_at) },
          { header: 'Status', cell: e => <Status value={e.status} /> },
        ]} />
      {selected ? <EstimateDetail key={selected} id={selected} onChanged={() => setVersion(v => v + 1)} />
        : <div style={{ ...card, fontSize: 13, color: 'var(--jarvis-ts)' }}>Select an estimate to price it.</div>}
    </div>
  )
}
