/**
 * Sourcing: RFQs and bids, purchase orders with expediting, and vendors with
 * prequalification.
 *
 * API: RfqPanel's routes · /purchase-orders(/:id/{approve,issue,cancel,milestones,waive-factory-test})
 *      /vendors(/:id/{approve,prequalifications}) · /vendors/prequalifications/:id/decide
 */
import React, { useCallback, useEffect, useState } from 'react'
import { api, apiList, errorText } from '../registers/api'
import { Noted, Notice, ProjectPage, Register, Status, btn, card, day, label, money, opts, type Field } from '../registers/ui'
import { RfqPanel } from './RfqPanel'

// ─── Purchase orders ──────────────────────────────────────────────────────────

interface Order {
  id: string; po_number: string; title: string; vendor_name: string; status: string; subtotal: string; tax_amount: string; total_amount: string
  required_date: string | null; delivery_date: string | null; long_lead: boolean; bid_submission_id: string | null; shipping_to: string | null; notes: string | null
}
interface Milestone {
  id: string; kind: string; planned_date: string | null; forecast_date: string | null; actual_date: string | null
  result: string | null; notes: string | null; history: { result: string; date: string | null; notes: string | null }[]; late: boolean; blocked_by: string | null
}
const KIND: Record<string, string> = { fat: 'Factory acceptance test' }
const kindLabel = (k: string) => KIND[k] ?? label(k)
const open = (o: Order) => ['draft', 'pending_approval'].includes(o.status)

function Milestones({ order, onChanged }: { order: Order; onChanged: () => void }) {
  const [version, setVersion] = useState(0)
  const [error, setError] = useState('')
  const [steps, setSteps] = useState<Milestone[] | null>(null)
  const path = `/purchase-orders/${order.id}/milestones`
  const live = ['issued', 'partial_delivery'].includes(order.status)
  const plannable = live || open(order) || order.status === 'approved'
  const load = useCallback(() => { api<Milestone[]>(path).then(m => setSteps(m ?? [])).catch(e => setError(errorText(e))) }, [path])
  useEffect(load, [load, version])
  // A recorded step can be corrected until a later one relies on it.
  const lastRecorded = steps?.filter(m => m.actual_date).at(-1)?.kind
  const changed = () => { setVersion(v => v + 1); onChanged() }
  const track = async () => { try { await api(path, { method: 'POST', body: {} }); setError(''); changed() } catch (e) { setError(errorText(e)) } }

  return (
    <>
      {error && <Notice kind="error">{error}</Notice>}
      {steps && steps.length <= 1 && plannable && (
        <div style={{ ...card, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, fontSize: 13, color: 'var(--jarvis-tx)' }}>
          This order tracks delivery only. For equipment built to order, track drawings, fabrication, the factory test and shipping too.
          <button type="button" style={btn('primary')} onClick={() => void track()}>Track fabrication</button>
        </div>
      )}
      <Register<Milestone>
        key={version} path={path} title={`Expediting: ${order.po_number} ${order.title}`} empty="No milestones."
        onChanged={() => { load(); onChanged() }}
        columns={[
          { header: 'Milestone', cell: m => kindLabel(m.kind) },
          { header: 'Planned', cell: m => day(m.planned_date) },
          { header: 'Forecast', cell: m => day(m.forecast_date) },
          { header: 'Actual', cell: m => day(m.actual_date) },
          { header: 'Result', cell: m => m.result ? label(m.result) : '—' },
          { header: 'State', cell: m => <Status value={m.result === 'fail' ? 'failed' : m.late ? 'late' : m.actual_date || m.result ? 'complete' : 'open'} /> },
          { header: 'Notes', cell: m => <Noted value={m.notes ?? (!m.actual_date && live ? m.blocked_by : null) ?? '—'}
            notes={m.history.map(h => `${label(h.result === 'fail' ? 'failed' : h.result)}${h.date ? ` ${h.date}` : ''}: ${h.notes ?? 'no findings recorded'}`)} /> },
        ]}
        actions={[
          { label: 'Plan', show: m => plannable && !m.actual_date && !m.result, method: 'PATCH', path: m => `${path}/${m.kind}`,
            fields: m => [{ key: 'planned_date', label: 'Planned', type: 'date', initial: m.planned_date ?? '' }, { key: 'forecast_date', label: 'Forecast', type: 'date', initial: m.forecast_date ?? '' }] },
          { label: 'Correct', show: m => live && m.kind === lastRecorded && (m.kind !== 'fat' || m.result === 'pass'), method: 'PATCH', path: m => `${path}/${m.kind}`,
            fields: m => [
              { key: 'actual_date', label: m.kind === 'fat' ? 'Test date' : 'Date it happened', type: 'date', required: true, initial: m.actual_date ?? '' },
              ...(m.kind === 'fat' ? [{ key: 'result', label: 'Result', type: 'select', required: true, options: opts(['pass', 'fail']), initial: m.result ?? '' }] satisfies Field[] : []),
              { key: 'notes', label: 'Notes', initial: m.notes ?? '' },
            ] },
          { label: 'Record', show: m => live && m.kind !== 'fat' && !m.actual_date && !m.blocked_by, method: 'PATCH', path: m => `${path}/${m.kind}`,
            fields: () => [{ key: 'actual_date', label: 'Date it happened', type: 'date', required: true }, { key: 'notes', label: 'Notes' }] },
          { label: 'Record test', show: m => live && m.kind === 'fat' && !['pass', 'waived'].includes(m.result ?? '') && !m.blocked_by, method: 'PATCH', path: m => `${path}/${m.kind}`,
            fields: () => [
              { key: 'actual_date', label: 'Test date', type: 'date', required: true },
              { key: 'result', label: 'Result', type: 'select', required: true, options: opts(['pass', 'fail']) },
              { key: 'notes', label: 'Findings' },
            ] },
          { label: 'Waive test', danger: true, show: m => live && m.kind === 'fat' && !m.blocked_by && !['pass', 'waived'].includes(m.result ?? ''), path: () => `/purchase-orders/${order.id}/waive-factory-test`,
            fields: () => [{ key: 'reason', label: 'Why the test is not needed', type: 'textarea', required: true }] },
        ]} />
    </>
  )
}

function Orders({ projectId }: { projectId: string }) {
  const [vendors, setVendors] = useState<{ id: string; name: string; status: string }[]>([])
  const [selected, setSelected] = useState<Order | null>(null)
  const [version, setVersion] = useState(0)
  const [error, setError] = useState('')
  const reload = async (id?: string) => {
    setVersion(v => v + 1)
    if (id) try { setSelected(await api<Order>(`/purchase-orders/${id}`)) } catch (e) { setError(errorText(e)) }
  }
  useEffect(() => { apiList<(typeof vendors)[number]>('/vendors?limit=100').then(setVendors).catch(e => setError(errorText(e))) }, [])

  const usable = vendors.filter(v => !['suspended', 'blacklisted'].includes(v.status)).map(v => ({ value: v.id, label: v.name }))
  const fields: Field[] = [
    { key: 'po_number', label: 'PO number', required: true },
    { key: 'title', label: 'Title', required: true },
    { key: 'vendor_id', label: 'Vendor', type: 'select', required: true, options: usable },
    { key: 'subtotal', label: 'Subtotal ($)', type: 'number', required: true },
    { key: 'tax_amount', label: 'Tax ($)', type: 'number' },
    { key: 'required_date', label: 'Required on site', type: 'date' },
    { key: 'shipping_to', label: 'Ship to' },
    { key: 'long_lead', label: 'Long-lead item', type: 'checkbox' },
    { key: 'track_milestones', label: 'Track fabrication and factory test', type: 'checkbox' },
    { key: 'notes', label: 'Notes', type: 'textarea' },
  ]
  return (
    <>
      {error && <Notice kind="error">{error}</Notice>}
      <Register<Order>
        key={version} path={`/purchase-orders?project_id=${projectId}&limit=100`} createPath="/purchase-orders" createBody={{ project_id: projectId }}
        title="Purchase orders" noun="order" fields={fields}
        empty="No purchase orders yet. Award an equipment package, or add an order directly."
        onRow={setSelected} selectedId={selected?.id} onChanged={() => { if (selected) void reload(selected.id) }}
        columns={[
          { header: 'PO', cell: o => o.po_number },
          { header: 'Title', cell: o => <Noted value={<>{o.title}{o.long_lead && <span style={{ fontSize: 11, color: 'var(--jarvis-amb)' }}> · long lead</span>}</>} notes={[o.shipping_to && `Ship to ${o.shipping_to}`, o.notes]} /> },
          { header: 'Vendor', cell: o => o.vendor_name },
          { header: 'Total', cell: o => money(o.total_amount) },
          { header: 'Required', cell: o => day(o.required_date) },
          { header: 'Delivered', cell: o => day(o.delivery_date) },
          { header: 'Status', cell: o => <Status value={o.status} /> },
        ]}
        actions={[
          { label: 'Edit', show: open, method: 'PATCH', path: o => `/purchase-orders/${o.id}`,
            fields: o => [
              { key: 'title', label: 'Title', required: true, initial: o.title },
              // An order raised from an award is priced by the bid.
              ...(o.bid_submission_id ? [] : [
                { key: 'subtotal', label: 'Subtotal ($)', type: 'number', required: true, initial: String(Number(o.subtotal)) },
                { key: 'tax_amount', label: 'Tax ($)', type: 'number', required: true, initial: String(Number(o.tax_amount)) },
              ] satisfies Field[]),
              { key: 'shipping_to', label: 'Ship to', initial: o.shipping_to ?? '' },
              { key: 'required_date', label: 'Required on site', type: 'date', initial: o.required_date ? day(o.required_date) : '' },
              { key: 'notes', label: 'Notes', type: 'textarea', initial: o.notes ?? '' },
            ] },
          { label: 'Request approval', show: o => o.status === 'draft', method: 'PATCH', path: o => `/purchase-orders/${o.id}`, body: { status: 'pending_approval' } },
          { label: 'Approve', show: o => o.status === 'pending_approval', path: o => `/purchase-orders/${o.id}/approve` },
          { label: 'Issue to vendor', show: o => o.status === 'approved', path: o => `/purchase-orders/${o.id}/issue` },
          { label: 'Part delivered', show: o => o.status === 'issued', method: 'PATCH', path: o => `/purchase-orders/${o.id}`, body: { status: 'partial_delivery' } },
          { label: 'Undo part delivery', show: o => o.status === 'partial_delivery', path: o => `/purchase-orders/${o.id}/issue`, body: { undo: true }, fields: () => [] },
          { label: 'Invoiced', show: o => o.status === 'delivered', method: 'PATCH', path: o => `/purchase-orders/${o.id}`, body: { status: 'invoiced' } },
          { label: 'Close', show: o => o.status === 'invoiced', method: 'PATCH', path: o => `/purchase-orders/${o.id}`, body: { status: 'closed' } },
          { label: 'Discard', danger: true, show: open, method: 'PATCH', path: o => `/purchase-orders/${o.id}`, body: { status: 'cancelled' }, fields: () => [] },
          { label: 'Cancel order', danger: true, show: o => ['approved', 'issued'].includes(o.status), path: o => `/purchase-orders/${o.id}/cancel`, fields: () => [{ key: 'reason', label: 'Reason', required: true }] },
        ]} />
      {selected ? <Milestones key={`${selected.id}-${selected.status}`} order={selected} onChanged={() => void reload(selected.id)} />
        : <div style={{ ...card, fontSize: 13, color: 'var(--jarvis-ts)' }}>Select an order to plan and record its drawings, fabrication, factory test and delivery.</div>}
    </>
  )
}

// ─── Vendors ──────────────────────────────────────────────────────────────────

interface Vendor { id: string; code: string; name: string; type: string | null; status: string; country: string | null; primary_contact: string | null; email: string | null; phone: string | null }
interface Prequalification {
  id: string; annual_revenue: string | null; bonding_capacity: string | null; emr: string | null; trir: string | null
  years_experience: number | null; reference_projects: string | null; status: string; decision_notes: string | null; expires_on: string | null; decided_by_name: string | null
}
const contactFields = (v?: Vendor): Field[] => [
  { key: 'type', label: 'Type', type: 'select', options: opts(['supplier', 'contractor', 'consultant']), initial: v?.type ?? '' },
  { key: 'primary_contact', label: 'Contact', initial: v?.primary_contact ?? '' },
  { key: 'email', label: 'Email', initial: v?.email ?? '' },
  { key: 'phone', label: 'Phone', initial: v?.phone ?? '' },
]

function Vendors() {
  const [selected, setSelected] = useState<Vendor | null>(null)
  const [version, setVersion] = useState(0)
  return (
    <>
      <Register<Vendor>
        key={version} path="/vendors?limit=100" createPath="/vendors" title="Vendors" noun="vendor"
        empty="No vendors yet. Add a vendor before entering bids or raising orders."
        fields={[{ key: 'code', label: 'Vendor code', required: true }, { key: 'name', label: 'Name', required: true }, ...contactFields(), { key: 'country', label: 'Country (two letters)' }]}
        onRow={setSelected} selectedId={selected?.id}
        columns={[
          { header: 'Code', cell: v => v.code },
          { header: 'Name', cell: v => v.name },
          { header: 'Type', cell: v => v.type ? label(v.type) : '—' },
          { header: 'Contact', cell: v => [v.primary_contact, v.email, v.phone].filter(Boolean).join(' · ') || '—' },
          { header: 'Status', cell: v => <Status value={v.status} /> },
        ]}
        actions={[
          { label: 'Edit', show: () => true, method: 'PATCH', path: v => `/vendors/${v.id}`, fields: v => [{ key: 'name', label: 'Name', required: true, initial: v.name }, ...contactFields(v)] },
          { label: 'Approve', show: v => ['prospect', 'qualified'].includes(v.status), path: v => `/vendors/${v.id}/approve` },
          { label: 'Suspend', danger: true, show: v => !['suspended', 'blacklisted'].includes(v.status), method: 'PATCH', path: v => `/vendors/${v.id}`, body: { status: 'suspended' } },
          { label: 'Reinstate', show: v => v.status === 'suspended', method: 'PATCH', path: v => `/vendors/${v.id}`, body: { status: 'prospect' } },
        ]} />
      {selected ? (
        <Register<Prequalification>
          key={selected.id} path={`/vendors/${selected.id}/prequalifications`} title={`Prequalification: ${selected.name}`} noun="submission"
          empty="No prequalification on file. Record what the vendor sent, then qualify or reject it."
          onChanged={() => setVersion(v => v + 1)}
          fields={[
            { key: 'annual_revenue', label: 'Annual revenue ($)', type: 'number' },
            { key: 'bonding_capacity', label: 'Bonding capacity ($)', type: 'number' },
            { key: 'emr', label: 'Experience modification rate (EMR)', type: 'number' },
            { key: 'trir', label: 'Recordable incident rate (TRIR)', type: 'number' },
            { key: 'years_experience', label: 'Years in business', type: 'number' },
            { key: 'reference_projects', label: 'Reference projects', type: 'textarea' },
          ]}
          columns={[
            { header: 'Revenue', cell: q => money(q.annual_revenue) },
            { header: 'Bonding', cell: q => money(q.bonding_capacity) },
            { header: 'EMR', cell: q => q.emr == null ? '—' : Number(q.emr) },
            { header: 'TRIR', cell: q => q.trir == null ? '—' : Number(q.trir) },
            { header: 'Years', cell: q => q.years_experience ?? '—' },
            { header: 'References', cell: q => q.reference_projects ?? '—' },
            { header: 'Expires', cell: q => day(q.expires_on) },
            { header: 'Decision', cell: q => <><Status value={q.status} />{(q.decision_notes || q.decided_by_name) && <div style={{ fontSize: 11, color: 'var(--jarvis-ts)' }}>{[q.decided_by_name, q.decision_notes].filter(Boolean).join(': ')}</div>}</> },
          ]}
          actions={[{
            label: 'Decide', show: q => q.status === 'pending', path: q => `/vendors/prequalifications/${q.id}/decide`,
            fields: () => [
              { key: 'decision', label: 'Decision', type: 'select', required: true, options: opts(['qualified', 'conditional', 'rejected']) },
              { key: 'expires_on', label: 'Valid until', type: 'date' },
              { key: 'decision_notes', label: 'Conditions or reason', type: 'textarea' },
            ],
          }]} />
      ) : <div style={{ ...card, fontSize: 13, color: 'var(--jarvis-ts)' }}>Select a vendor to see its prequalification.</div>}
    </>
  )
}

export default function SourcingView() {
  return (
    <ProjectPage title="Sourcing" subtitle="From request for quotation to delivery on site."
      tabs={[{ id: 'rfqs', label: 'RFQs and bids' }, { id: 'orders', label: 'Purchase orders' }, { id: 'vendors', label: 'Vendors' }]}>
      {(projectId, tab) => tab === 'rfqs' ? <RfqPanel key={projectId} projectId={projectId} />
        : tab === 'orders' ? <Orders key={projectId} projectId={projectId} />
        : <Vendors />}
    </ProjectPage>
  )
}
