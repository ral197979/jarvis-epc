/**
 * RFQs: a package goes out, vendors' bids are entered, checked and leveled side
 * by side, and one is awarded as a subcontract or a purchase order.
 *
 * API: /projects/:id/bid-packages · /bid-packages/:id/{evaluation,submissions,issue,close,cancel,rescind-award}
 *      /bid-submissions/:id/{evaluation,leveling,offers,withdraw,award}
 */
import React, { useCallback, useEffect, useState } from 'react'
import { api, apiList, errorText } from '../registers/api'
import { Empty, FieldForm, Noted, Notice, Register, Status, Table, btn, card, day, label, money, opts, type Column, type Field } from '../registers/ui'

interface Package {
  id: string; pkgNumber: number; title: string; status: string; packageType: 'subcontract' | 'equipment'
  budgetAmount: number | null; bidDueDate: string | null; requiredOnSite: string | null; longLead: boolean; submissionCount?: number
  scope: string | null; csiCode: string | null
}
interface Leveling { id: string; category: string; description: string; amount: string }
interface Bid {
  id: string; vendor_id: string; vendor_name: string; status: string; current_amount: string | null; leveled_price: number | null; price_rank: number | null
  compliant: boolean | null; compliance_notes: string | null; technical_score: string | null; delivery_weeks: number | null
  exclusions: string | null; notes: string | null; ranking: string | null; late: boolean
  prequalification: string | null; prequalification_expired: boolean | null
  offers: { id: string; round: number; amount: string }[]; leveling: Leveling[]
}
interface Evaluation { package: { status: string; title: string; package_type: string; budget_amount: string | null; rescinded_reason: string | null }; bids: Bid[] }
interface Vendor { id: string; name: string; status: string }

const text = (v: string | number | boolean | null): string => v == null ? '' : String(v)

const PACKAGE_FIELDS: Field[] = [
  { key: 'title', label: 'Title', required: true },
  { key: 'packageType', label: 'What you are buying', type: 'select', required: true, options: [{ value: 'equipment', label: 'Equipment or materials (purchase order)' }, { value: 'subcontract', label: 'Work on site (subcontract)' }] },
  { key: 'budgetAmount', label: 'Budget ($)', type: 'number' },
  { key: 'bidDueDate', label: 'Bids due', type: 'date' },
  { key: 'requiredOnSite', label: 'Required on site', type: 'date' },
  { key: 'csiCode', label: 'CSI code' },
  { key: 'longLead', label: 'Long-lead item', type: 'checkbox' },
  { key: 'scope', label: 'Scope', type: 'textarea' },
]

/** What is being bought decides what the award creates, so it is chosen once. The rest can be corrected until bidding closes. */
const editPackage = (p: Package): Field[] => PACKAGE_FIELDS.filter(f => f.key !== 'packageType')
  .map(f => ({ ...f, initial: text(p[f.key as 'title' | 'budgetAmount' | 'bidDueDate' | 'requiredOnSite' | 'csiCode' | 'longLead' | 'scope']) }))

const bidFields = (b?: Bid): Field[] => [
  { key: 'bidAmount', label: 'Quoted price ($)', type: 'number', required: true, initial: b?.current_amount ? String(Number(b.current_amount)) : '' },
  { key: 'deliveryWeeks', label: 'Delivery (weeks)', type: 'number', initial: text(b?.delivery_weeks ?? null) },
  { key: 'exclusions', label: 'Exclusions', type: 'textarea', initial: b?.exclusions ?? '' },
  { key: 'notes', label: 'Notes', type: 'textarea', initial: b?.notes ?? '' },
]

type Act = { title: string; submit: string; fields: Field[]; path: string; method?: 'POST' | 'PATCH'; body?: Record<string, unknown> }

function evaluateAction(b: Bid): Act {
  return {
    title: `Evaluate ${b.vendor_name}`, submit: 'Save evaluation', path: `/bid-submissions/${b.id}/evaluation`, method: 'PATCH',
    fields: [
      { key: 'compliant', label: 'Meets every mandatory requirement', type: 'yesno', initial: b.compliant == null ? '' : String(b.compliant) },
      { key: 'technical_score', label: 'Technical score (0–100)', type: 'number', initial: b.technical_score == null ? '' : String(Number(b.technical_score)) },
      { key: 'ranking', label: 'Recommendation', type: 'select', options: opts(['preferred', 'runner_up']), initial: b.ranking ?? '' },
      { key: 'compliance_notes', label: 'Notes (required when not compliant)', type: 'textarea', initial: b.compliance_notes ?? '' },
    ],
  }
}
const levelAction = (b: Bid): Act => ({
  title: `Adjust ${b.vendor_name} for comparison`, submit: 'Add adjustment', path: `/bid-submissions/${b.id}/leveling`,
  fields: [
    { key: 'category', label: 'Reason', type: 'select', required: true, options: opts(['scope_gap', 'exclusion', 'freight', 'tax', 'commercial', 'other']) },
    { key: 'amount', label: 'Amount to add ($, negative to deduct)', type: 'number', required: true },
    { key: 'description', label: 'What is missing or different', required: true },
  ],
})
const offerAction = (b: Bid): Act => ({
  title: `New offer from ${b.vendor_name}`, submit: 'Record offer', path: `/bid-submissions/${b.id}/offers`,
  fields: [{ key: 'amount', label: 'New price ($)', type: 'number', required: true }, { key: 'notes', label: 'Notes' }],
})
const withdrawAction = (b: Bid): Act => ({
  title: `${b.vendor_name} withdrew`, submit: 'Record withdrawal', path: `/bid-submissions/${b.id}/withdraw`,
  fields: [{ key: 'reason', label: 'Reason given', required: true }],
})
const awardAction = (b: Bid, equipment: boolean): Act => ({
  title: `Award to ${b.vendor_name} at ${money(b.current_amount)}`, submit: equipment ? 'Award and create purchase order' : 'Award and create subcontract',
  path: `/bid-submissions/${b.id}/award`,
  fields: equipment
    ? [{ key: 'poNumber', label: 'PO number (blank to number it automatically)' }]
    : [
      { key: 'retentionPct', label: 'Retention (%)', type: 'number', required: true, initial: '10' },
      { key: 'startDate', label: 'Start', type: 'date' }, { key: 'endDate', label: 'End', type: 'date' },
    ],
})

const small: React.CSSProperties = { fontSize: 11, color: 'var(--jarvis-ts)' }

function Prequal({ bid }: { bid: Bid }) {
  const text = !bid.prequalification ? 'Not prequalified' : bid.prequalification_expired ? 'Prequalification expired' : `Prequalification: ${bid.prequalification}`
  const ok = (bid.prequalification === 'qualified' || bid.prequalification === 'conditional') && !bid.prequalification_expired
  return <div style={{ ...small, color: ok ? 'var(--jarvis-ts)' : 'var(--jarvis-amb)' }}>{text}</div>
}

function Evaluate({ pkg, onChanged }: { pkg: Package; onChanged: () => void }) {
  const [data, setData] = useState<Evaluation | null>(null)
  const [vendors, setVendors] = useState<Vendor[]>([])
  const [error, setError] = useState('')
  const [warnings, setWarnings] = useState<string[]>([])
  const [result, setResult] = useState('')
  const [act, setAct] = useState<Act | null>(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    try { setData(await api<Evaluation>(`/bid-packages/${pkg.id}/evaluation`)) } catch (e) { setError(errorText(e)) }
  }, [pkg.id])
  useEffect(() => { void load() }, [load])
  useEffect(() => { apiList<Vendor>('/vendors?limit=100').then(setVendors).catch(e => setError(errorText(e))) }, [])

  const refresh = async () => { await load(); onChanged() }
  const send = async (path: string, method: 'POST' | 'PATCH' | 'DELETE' = 'POST', body: Record<string, unknown> = {}) => {
    const r = await api<{ warnings?: string[]; purchaseOrder?: { po_number: string } | null; subcontract?: { sc_number: number } | null } | undefined>(path, { method, body })
    setError(''); setAct(null); setWarnings(r?.warnings ?? [])
    setResult(r?.purchaseOrder ? `Created purchase order ${r.purchaseOrder.po_number}. It is waiting for approval under Purchase orders.`
      : r?.subcontract ? `Created subcontract SC-${String(r.subcontract.sc_number).padStart(3, '0')}. It is listed under Subcontracts.` : '')
    await refresh()
  }
  const run = (path: string, method?: 'POST' | 'DELETE') => { setBusy(true); void send(path, method).catch(e => setError(errorText(e))).finally(() => setBusy(false)) }

  if (!data) return <section style={card}>{error ? <Notice kind="error">{error}</Notice> : <Empty>Loading…</Empty>}</section>
  const status = data.package.status, equipment = data.package.package_type === 'equipment'
  // Prices stay sealed from evaluation until bidding closes.
  const closed = status === 'closed', open = status === 'issued' || closed
  const entered = new Set(data.bids.map(b => b.vendor_id))
  const invitees = vendors.filter(v => !entered.has(v.id) && v.status !== 'suspended' && v.status !== 'blacklisted')

  const enter: Act = {
    title: 'Enter a bid received', submit: 'Save bid', path: `/bid-packages/${pkg.id}/submissions`,
    fields: [
      { key: 'vendorId', label: 'Vendor', type: 'select', required: true, options: invitees.map(v => ({ value: v.id, label: v.name })) },
      ...bidFields(),
    ],
  }
  const correct = (b: Bid): Act => ({
    title: `Correct the bid from ${b.vendor_name}`, submit: 'Save bid', path: `/bid-packages/${pkg.id}/submissions`, body: { vendorId: b.vendor_id },
    fields: [{ key: 'revised', label: 'Did the vendor send a new price?', type: 'yesno', required: true }, ...bidFields(b)],
  })

  const columns: Column<Bid>[] = [
    { header: 'Vendor', cell: b => <><strong>{b.vendor_name}</strong><Prequal bid={b} />{b.late && <div style={{ ...small, color: 'var(--jarvis-amb)' }}>Received after the due date</div>}</> },
    { header: 'Price', cell: b => <>{money(b.current_amount)}{b.offers.length > 1 && <div style={small}>{b.offers.map(o => `R${o.round} ${money(o.amount)}`).join(' → ')}</div>}</> },
    { header: 'Adjustments', cell: b => b.leveling.length === 0 ? '—' : b.leveling.map(l => (
      <div key={l.id} style={{ fontSize: 12 }}>
        {Number(l.amount) >= 0 ? '+' : ''}{money(l.amount)} {l.description} <span style={small}>({label(l.category).toLowerCase()})</span>
        {closed && b.status === 'pending' && <button type="button" aria-label={`Remove adjustment ${l.description}`} disabled={busy} onClick={() => run(`/bid-submissions/${b.id}/leveling/${l.id}`, 'DELETE')} style={{ ...btn(), border: 'none', padding: '0 6px' }}>✕</button>}
      </div>)) },
    { header: 'Leveled price', cell: b => <><strong>{money(b.leveled_price)}</strong>{b.price_rank != null && <div style={small}>#{b.price_rank} of the compliant bids</div>}</> },
    { header: 'Compliant', cell: b => <>{b.compliant == null ? 'Not checked' : b.compliant ? 'Yes' : 'No'}{b.compliance_notes && <div style={small}>{b.compliance_notes}</div>}</> },
    { header: 'Technical', cell: b => b.technical_score == null ? '—' : `${Number(b.technical_score)}/100` },
    { header: 'Delivery', cell: b => b.delivery_weeks == null ? '—' : `${b.delivery_weeks} wk` },
    { header: 'Exclusions', cell: b => <Noted value={b.exclusions ?? '—'} notes={[b.notes && `Notes: ${b.notes}`]} /> },
    { header: 'Status', cell: b => <><Status value={b.status} />{b.ranking && <div style={small}>{label(b.ranking)}</div>}</> },
    { header: '', cell: b => open && b.status === 'pending' && (
      <span style={{ display: 'flex', gap: 6, flexWrap: 'wrap', minWidth: 160 }}>
        {closed && <>
          <button type="button" style={btn()} onClick={() => setAct(evaluateAction(b))}>Evaluate</button>
          <button type="button" style={btn()} onClick={() => setAct(levelAction(b))}>Adjust</button>
          <button type="button" style={btn()} onClick={() => setAct(offerAction(b))}>New offer</button>
        </>}
        {status === 'issued' && <button type="button" style={btn()} onClick={() => setAct(correct(b))}>Correct</button>}
        <button type="button" style={btn()} onClick={() => setAct(withdrawAction(b))}>Withdraw</button>
        {closed && b.compliant === true && <button type="button" style={btn('primary')} onClick={() => setAct(awardAction(b, equipment))}>Award</button>}
      </span>
    ) },
  ]

  return (
    <section style={card} aria-label="Bid evaluation">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 10 }}>
        <h2 style={{ fontSize: 15, fontWeight: 700, color: 'var(--jarvis-tx)', margin: 0 }}>BP-{String(pkg.pkgNumber).padStart(3, '0')} {data.package.title} <Status value={status} /></h2>
        <span style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {status === 'draft' && <button type="button" disabled={busy} style={btn('primary')} onClick={() => run(`/bid-packages/${pkg.id}/issue`)}>Issue to bidders</button>}
          {status === 'issued' && <button type="button" style={btn('primary')} onClick={() => setAct(enter)}>Enter bid</button>}
          {status === 'issued' && <button type="button" disabled={busy} style={btn()} onClick={() => run(`/bid-packages/${pkg.id}/close`)}>Close bidding</button>}
          {['draft', 'issued', 'closed'].includes(status) && <button type="button" style={btn('danger')} onClick={() => setAct({ title: 'Cancel this package? Its bids stay on file but can no longer be awarded.', submit: 'Yes, cancel the package', path: `/bid-packages/${pkg.id}/cancel`, fields: [] })}>Cancel package</button>}
          {status === 'awarded' && <button type="button" style={btn('danger')} onClick={() => setAct({ title: 'Rescind the award', submit: 'Rescind award', path: `/bid-packages/${pkg.id}/rescind-award`, fields: [{ key: 'reason', label: 'Reason', type: 'textarea', required: true }] })}>Rescind award</button>}
        </span>
      </div>
      {error && <Notice kind="error">{error}</Notice>}
      {result && <Notice kind="info">{result}</Notice>}
      {warnings.map(w => <Notice key={w} kind="warn">{w}</Notice>)}
      {data.package.rescinded_reason && status === 'closed' && <Notice kind="warn">An earlier award was rescinded: {data.package.rescinded_reason}</Notice>}
      {act && (
        <div style={{ borderTop: '1px solid var(--jarvis-bd)', paddingTop: 12 }}>
          <h3 style={{ fontSize: 13, margin: '0 0 8px', color: 'var(--jarvis-tx)' }}>{act.title}</h3>
          <FieldForm focus key={act.title} fields={act.fields} submitLabel={act.submit} onCancel={() => setAct(null)} onSubmit={body => send(act.path, act.method, { ...act.body, ...body })} />
        </div>
      )}
      {data.bids.length ? <Table rows={data.bids} columns={columns} />
        : <Empty>{status === 'draft' ? 'Issue the package, then enter each bid as it arrives.' : status === 'issued' ? 'No bids entered yet.' : 'No bids were received.'}</Empty>}
      {status === 'issued' && data.bids.length > 0 && <p style={small}>Close bidding to compare and award. After that no new bidders can be added, but each one can still send a new offer.</p>}
    </section>
  )
}

export function RfqPanel({ projectId }: { projectId: string }) {
  const [selected, setSelected] = useState<Package | null>(null)
  const [version, setVersion] = useState(0)
  const [edited, setEdited] = useState(0)
  return (
    <>
      <Register<Package>
        key={version} path={`/projects/${projectId}/bid-packages`} rowsKey="bidPackages" title="Bid packages" noun="package" fields={PACKAGE_FIELDS}
        empty="No bid packages yet. Add one for each item or scope of work you are buying."
        onRow={setSelected} selectedId={selected?.id}
        columns={[
          { header: 'No.', cell: p => `BP-${String(p.pkgNumber).padStart(3, '0')}` },
          { header: 'Title', cell: p => <Noted value={<>{p.title}{p.longLead && <span style={{ ...small, color: 'var(--jarvis-amb)' }}> · long lead</span>}</>} notes={[p.scope]} /> },
          { header: 'Buying', cell: p => label(p.packageType) },
          { header: 'Budget', cell: p => money(p.budgetAmount) },
          { header: 'Bids due', cell: p => day(p.bidDueDate) },
          { header: 'Required on site', cell: p => day(p.requiredOnSite) },
          { header: 'Bids', cell: p => p.submissionCount ?? 0 },
          { header: 'Status', cell: p => <Status value={p.status} /> },
        ]}
        actions={[{ label: 'Edit', show: p => ['draft', 'issued'].includes(p.status), method: 'PATCH', path: p => `/bid-packages/${p.id}`, fields: editPackage }]}
        onChanged={() => setEdited(v => v + 1)} />
      {selected ? <Evaluate key={`${selected.id}-${edited}`} pkg={selected} onChanged={() => setVersion(v => v + 1)} />
        : <div style={{ ...card, fontSize: 13, color: 'var(--jarvis-ts)' }}>Select a package to enter, compare and award its bids.</div>}
    </>
  )
}
