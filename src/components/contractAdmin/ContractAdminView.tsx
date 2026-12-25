/**
 * Contract administration: bonds and insurance, claims, delay damages.
 *
 * API: /projects/:id/securities · /projects/:id/claims · /projects/:id/delay-damages
 */
import React, { useCallback, useEffect, useState } from 'react'
import { api, apiList, errorText } from '../registers/api'
import { Empty, FieldForm, Noted, Notice, ProjectPage, Register, Status, btn, card, day, label, money, opts, type Field } from '../registers/ui'

// ─── Bonds and insurance ──────────────────────────────────────────────────────

interface Security {
  id: string; kind: string; provider: string; reference: string; amount: string
  effective_date: string; expiry_date: string | null; status: string; notes: string | null
}
const SECURITY_KINDS = ['performance_bond', 'payment_bond', 'advance_payment_bond', 'warranty_bond',
  'insurance_liability', 'insurance_builders_risk', 'insurance_workers_comp', 'insurance_professional']
const kindLabel = (k: string) => k.startsWith('insurance_') ? `${label(k.slice(10))} insurance` : label(k)

const Securities = ({ projectId }: { projectId: string }) => (
  <Register<Security>
    path={`/projects/${projectId}/securities`} title="Bonds and insurance" noun="bond or policy"
    empty="No bonds or insurance recorded. A performance bond and insurance are normally due before the notice to proceed."
    fields={[
      { key: 'kind', label: 'Type', type: 'select', required: true, options: SECURITY_KINDS.map(k => ({ value: k, label: kindLabel(k) })) },
      { key: 'provider', label: 'Surety or insurer', required: true },
      { key: 'reference', label: 'Bond or policy number', required: true },
      { key: 'amount', label: 'Amount ($)', type: 'number', required: true },
      { key: 'effective_date', label: 'Effective', type: 'date', required: true },
      { key: 'expiry_date', label: 'Expires', type: 'date' },
      { key: 'notes', label: 'Notes', type: 'textarea' },
    ]}
    columns={[
      { header: 'Type', cell: s => <Noted value={kindLabel(s.kind)} notes={[s.notes]} /> },
      { header: 'Surety or insurer', cell: s => s.provider },
      { header: 'Number', cell: s => s.reference },
      { header: 'Amount', cell: s => money(s.amount) },
      { header: 'Effective', cell: s => day(s.effective_date) },
      { header: 'Expires', cell: s => day(s.expiry_date) },
      { header: 'Status', cell: s => <Status value={s.status} /> },
    ]}
    actions={[{ label: 'Release', show: s => s.status !== 'released', path: s => `/securities/${s.id}/release`, fields: () => [] }]} />
)

// ─── Claims ───────────────────────────────────────────────────────────────────

interface Claim {
  id: string; claim_no: number; direction: string; category: string; title: string; event_date: string
  notice_due: string | null; notice_date: string | null; notice_late: boolean
  amount_claimed: string; days_claimed: number; status: string; settled_amount: string | null; settled_days: number | null
  description: string | null; decision_notes: string | null; change_order_number: number | null
}
interface ChangeOrder { id: string; coNumber: number; title: string }
const coNo = (n: number) => `CO-${String(n).padStart(3, '0')}`
const settleFields = (c: Claim, changeOrders: ChangeOrder[]): Field[] => [
  { key: 'settled_amount', label: 'Settled amount ($)', type: 'number', required: true, initial: String(c.amount_claimed) },
  { key: 'settled_days', label: 'Extension granted (days)', type: 'number', required: true, initial: String(c.days_claimed) },
  // Linking it stops the same days from extending the completion date twice.
  { key: 'change_order_id', label: `Change order carrying these days${changeOrders.length === 200 ? ' (200 newest)' : ''}`, type: 'select', options: changeOrders.map(o => ({ value: o.id, label: `${coNo(o.coNumber)} ${o.title}` })) },
  { key: 'decision_notes', label: 'Basis of settlement', type: 'textarea', required: true },
]
const reasonField = (): Field[] => [{ key: 'decision_notes', label: 'Reason', type: 'textarea', required: true }]

function Claims({ projectId }: { projectId: string }) {
  const [changeOrders, setChangeOrders] = useState<ChangeOrder[]>([])
  const [error, setError] = useState('')
  useEffect(() => { apiList<ChangeOrder>(`/projects/${projectId}/change-orders?limit=200`, 'items').then(setChangeOrders).catch(e => setError(errorText(e))) }, [projectId])
  return (
    <>
      {error && <Notice kind="error">Change orders could not be loaded, so a settlement cannot be linked to one. {error}</Notice>}
      <Register<Claim>
        path={`/projects/${projectId}/claims`} title="Claims" noun="claim"
        empty="No claims. Record the event as soon as it happens: most contracts bar a claim if notice is late."
        fields={[
          { key: 'title', label: 'Title', required: true },
          { key: 'direction', label: 'Direction', type: 'select', required: true, options: opts(['to_owner', 'from_subcontractor']) },
          { key: 'category', label: 'Category', type: 'select', required: true, options: opts(['delay', 'disruption', 'scope', 'payment', 'other']) },
          { key: 'event_date', label: 'Event date', type: 'date', required: true },
          { key: 'notice_due', label: 'Notice due by', type: 'date' },
          { key: 'amount_claimed', label: 'Amount claimed ($)', type: 'number' },
          { key: 'days_claimed', label: 'Days claimed', type: 'number' },
          { key: 'description', label: 'What happened', type: 'textarea' },
        ]}
        columns={[
          { header: 'No.', cell: c => `CL-${String(c.claim_no).padStart(3, '0')}` },
          { header: 'Title', cell: c => <Noted value={c.title} notes={[c.description]} /> },
          { header: 'Direction', cell: c => label(c.direction) },
          { header: 'Event', cell: c => day(c.event_date) },
          { header: 'Notice', cell: c => c.notice_date ? <>Given {day(c.notice_date)}{c.notice_late && ' (late)'}</> : c.notice_due ? <span style={{ color: c.notice_late ? 'var(--jarvis-red)' : undefined }}>Due {day(c.notice_due)}{c.notice_late && ' (overdue)'}</span> : 'Not given' },
          { header: 'Claimed', cell: c => `${money(c.amount_claimed)} / ${c.days_claimed} d` },
          { header: 'Settled', cell: c => c.settled_amount != null ? `${money(c.settled_amount)} / ${c.settled_days ?? 0} d` : '—' },
          { header: 'Status', cell: c => <Noted value={<Status value={c.status} />} notes={[c.decision_notes, c.change_order_number != null && `Carried by ${coNo(c.change_order_number)}`]} /> },
        ]}
        actions={[
          { label: 'Submit', show: c => c.status === 'draft', path: c => `/claims/${c.id}/submit`, fields: c => [{ key: 'notice_date', label: 'Date notice was given', type: 'date', required: true, initial: c.notice_date ? day(c.notice_date) : '' }] },
          { label: 'Settle', show: c => c.status === 'submitted', path: c => `/claims/${c.id}/settle`, fields: c => settleFields(c, changeOrders) },
          { label: 'Reject', show: c => c.status === 'submitted', path: c => `/claims/${c.id}/reject`, fields: reasonField },
          { label: 'Withdraw', show: c => c.status === 'draft' || c.status === 'submitted', path: c => `/claims/${c.id}/withdraw`, fields: reasonField },
        ]} />
    </>
  )
}

// ─── Delay damages ────────────────────────────────────────────────────────────

interface Delay {
  terms: { completion_date: string; grace_days: number; rate_per_day: string; cap_amount: string | null } | null
  result: { adjustedCompletionDate: string; basis: string; basisDate: string; daysLate: number; chargeableDays: number; exposure: number; capped: boolean } | null
  extension: { changeOrderDays: number; claimDays: number }
}
const BASIS: Record<string, string> = { actual: 'the recorded finish', planned: 'the planned finish', today: "today's date (no later finish is recorded)" }

function DelayDamages({ projectId }: { projectId: string }) {
  const [data, setData] = useState<Delay | null>(null)
  const [error, setError] = useState('')
  const [editing, setEditing] = useState(false)
  const load = useCallback(() => api<Delay>(`/projects/${projectId}/delay-damages`).then(d => { setData(d); setError('') }).catch(e => setError(errorText(e))), [projectId])
  useEffect(() => { void load() }, [load])

  if (error) return <Notice kind="error">{error}</Notice>
  if (!data) return <Empty>Loading…</Empty>
  const { terms, result, extension } = data
  const fields: Field[] = [
    { key: 'completion_date', label: 'Contract completion date', type: 'date', required: true, initial: terms ? day(terms.completion_date) : '' },
    { key: 'rate_per_day', label: 'Damages per day ($)', type: 'number', required: true, initial: terms?.rate_per_day ?? '' },
    { key: 'grace_days', label: 'Grace period (days)', type: 'number', initial: String(terms?.grace_days ?? 0) },
    { key: 'cap_amount', label: 'Cap ($)', type: 'number', initial: terms?.cap_amount ?? '' },
  ]
  return (
    <section style={card} aria-label="Delay damages">
      <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 10 }}>
        <h2 style={{ fontSize: 15, margin: 0, color: 'var(--jarvis-tx)' }}>Delay damages</h2>
        {!editing && <button type="button" style={btn('primary')} onClick={() => setEditing(true)}>{terms ? 'Edit terms' : 'Enter contract terms'}</button>}
      </div>
      {editing && <FieldForm fields={fields} submitLabel="Save terms" onCancel={() => setEditing(false)}
        onSubmit={async body => { await api(`/projects/${projectId}/delay-damages`, { method: 'PUT', body }); setEditing(false); await load() }} />}
      {!terms || !result ? <Empty>No delay-damage terms entered, so exposure cannot be calculated.</Empty> : (
        <>
          <div style={{ fontSize: 28, fontWeight: 700, color: result.exposure > 0 ? 'var(--jarvis-red)' : 'var(--jarvis-grn)' }}>{money(result.exposure)}</div>
          <p style={{ fontSize: 13, color: 'var(--jarvis-tx)', margin: '4px 0 12px' }}>
            {result.daysLate === 0 ? 'On time' : `${result.daysLate} days late, ${result.chargeableDays} chargeable`}, measured against {BASIS[result.basis]} of {result.basisDate}.
            {result.capped && ' The contract cap applies.'}
          </p>
          <dl style={{ display: 'grid', gridTemplateColumns: 'max-content 1fr', gap: '4px 16px', fontSize: 13, color: 'var(--jarvis-tx)', margin: 0 }}>
            <dt>Contract completion</dt><dd style={{ margin: 0 }}>{day(terms.completion_date)}</dd>
            <dt>Extension granted</dt><dd style={{ margin: 0 }}>{extension.changeOrderDays} days from approved change orders, {extension.claimDays} days from settled claims</dd>
            <dt>Adjusted completion</dt><dd style={{ margin: 0 }}>{result.adjustedCompletionDate}</dd>
            <dt>Rate and grace</dt><dd style={{ margin: 0 }}>{money(terms.rate_per_day)} per day after {terms.grace_days} days</dd>
            <dt>Cap</dt><dd style={{ margin: 0 }}>{terms.cap_amount ? money(terms.cap_amount) : 'None'}</dd>
          </dl>
        </>
      )}
    </section>
  )
}

const TABS = [{ id: 'securities', label: 'Bonds & insurance' }, { id: 'claims', label: 'Claims' }, { id: 'delay', label: 'Delay damages' }] as const

export default function ContractAdminView() {
  return (
    <ProjectPage title="Contract admin" subtitle="Bonds, insurance, claims and delay damages." tabs={TABS}>
      {(projectId, tab) => tab === 'securities' ? <Securities key={projectId} projectId={projectId} />
        : tab === 'claims' ? <Claims key={projectId} projectId={projectId} />
        : <DelayDamages key={projectId} projectId={projectId} />}
    </ProjectPage>
  )
}
