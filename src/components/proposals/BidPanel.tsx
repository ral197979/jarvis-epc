/**
 * The life of one bid: stage, basis, internal review, submission, offers,
 * clarifications, award and notice to proceed.
 *
 * API: /proposals/:id/{bid,stage,log,request-review,review,submit,offers,award,notice-to-proceed}
 */
import React, { useCallback, useEffect, useState } from 'react'
import { ApiError, api, errorText } from '../registers/api'
import { FieldForm, Notice, Status, btn, day, input, label, money, opts, type Field } from '../registers/ui'

interface LogEntry { id: string; kind: string; reference: string | null; subject: string; detail: string | null; response: string | null; due_date: string | null; status: string }
interface Offer { id: string; round: number; amount: string; notes: string | null; created_at: string }
interface Bid {
  id: string; status: string; bid_stage: string; estimated_value: string; estimate_id: string | null; estimate_name: string | null; estimate_status: string | null; estimate_cost: string | null
  contingency_pct: string | null; margin_pct: string | null; risk_summary: string | null
  review_status: string; review_notes: string | null; reviewed_by_name: string | null
  bid_bond_required: boolean; bid_bond_amount: string | null; bid_bond_reference: string | null; bid_bond_expiry: string | null
  award_reference: string | null; contract_value: string | null; ntp_date: string | null
  project_id: string | null; project_code: string | null; project_name: string | null
  log: LogEntry[]; offers: Offer[]
}
interface Estimate { id: string; name: string; status: string; total_cost: string }

const DRAFT_STAGES     = ['opportunity', 'prequalification', 'rfp_received', 'estimating']
const SUBMITTED_STAGES = ['submitted', 'clarification', 'best_and_final', 'preferred_bidder', 'negotiation']
const LOG_FIELDS: Field[] = [
  { key: 'kind', label: 'Type', type: 'select', required: true, options: opts(['clarification', 'addendum', 'rfp', 'prequalification', 'exception', 'negotiation']) },
  { key: 'reference', label: 'Reference' },
  { key: 'due_date', label: 'Reply due', type: 'date' },
  { key: 'subject', label: 'Subject', required: true },
  { key: 'detail', label: 'Detail', type: 'textarea' },
]
const text = (v: string | null) => v == null ? '' : String(v)
const number = (v: string | null) => v == null ? '' : String(Number(v))

type Open = 'basis' | 'log' | 'offer' | 'return' | 'award' | 'ntp' | `answer:${string}` | null

const heading: React.CSSProperties = { fontSize: 13, fontWeight: 600, color: 'var(--jarvis-tx)', margin: '0 0 8px' }
const block: React.CSSProperties = { borderTop: '1px solid var(--jarvis-bd)', paddingTop: 14 }
const small: React.CSSProperties = { fontSize: 12, color: 'var(--jarvis-ts)' }

export function BidPanel({ proposalId, onChanged, onOpenProject }: {
  proposalId: string; onChanged: () => void; onOpenProject: (projectId: string) => void
}) {
  const [bid, setBid] = useState<Bid | null>(null)
  const [estimates, setEstimates] = useState<Estimate[]>([])
  const [error, setError] = useState('')
  const [warnings, setWarnings] = useState<string[]>([])
  const [open, setOpen] = useState<Open>(null)

  const load = useCallback(async () => {
    try { setBid(await api<Bid>(`/proposals/${proposalId}/bid`)) } catch (e) { setError(errorText(e)) }
  }, [proposalId])
  useEffect(() => { void load() }, [load])
  // Estimates are cost data. Someone who may not read them can still work the bid.
  useEffect(() => { api<Estimate[]>('/estimates').then(e => setEstimates(e ?? [])).catch(e => { if (!(e instanceof ApiError && e.status === 403)) setError(errorText(e)) }) }, [])

  if (!bid) return error ? <Notice kind="error">{error}</Notice> : <div style={small}>Loading…</div>

  const send = async (path: string, body: Record<string, unknown> = {}, method: 'POST' | 'PATCH' = 'POST') => {
    const r = await api<{ warnings?: string[] } | undefined>(`/proposals/${proposalId}/${path}`, { method, body })
    setError(''); setWarnings(r?.warnings ?? []); setOpen(null)
    await load(); onChanged()
  }
  const run = (path: string, body?: Record<string, unknown>) => { void send(path, body).catch(e => setError(errorText(e))) }
  const form = (fields: Field[], submit: string, path: string, method?: 'POST' | 'PATCH') => (
    <FieldForm focus key={`${path}-${bid.review_status}`} fields={fields} submitLabel={submit} onCancel={() => setOpen(null)} onSubmit={body => send(path, body, method)} />
  )

  const draft = bid.status === 'draft', submitted = bid.status === 'submitted', live = draft || submitted
  const stages = draft ? DRAFT_STAGES : submitted ? SUBMITTED_STAGES : []
  const awardable = !bid.project_id && (bid.status === 'won' || (submitted && bid.review_status === 'approved'))
  const linkable = estimates.filter(e => e.id === bid.estimate_id || e.status !== 'superseded')

  const basis: Field[] = [
    // After submission the reviewed margin and contingency are fixed. One that was never entered can still be filled in.
    ...(live ? [{ key: 'estimate_id', label: 'Estimate (becomes the budget)', type: 'select', initial: text(bid.estimate_id), options: linkable.map(e => ({ value: e.id, label: `${e.name} · ${money(e.total_cost)} · ${e.status}` })) }] satisfies Field[] : []),
    ...(draft || (live && bid.margin_pct == null) ? [{ key: 'margin_pct', label: 'Margin (%)', type: 'number', initial: number(bid.margin_pct) }] satisfies Field[] : []),
    ...(draft || (live && bid.contingency_pct == null) ? [{ key: 'contingency_pct', label: 'Contingency (%)', type: 'number', initial: number(bid.contingency_pct) }] satisfies Field[] : []),
    { key: 'bid_bond_required', label: 'Bid bond required', type: 'checkbox', initial: String(bid.bid_bond_required) },
    { key: 'bid_bond_amount', label: 'Bid bond amount ($)', type: 'number', initial: number(bid.bid_bond_amount) },
    { key: 'bid_bond_reference', label: 'Bid bond number', initial: text(bid.bid_bond_reference) },
    { key: 'bid_bond_expiry', label: 'Bid bond expires', type: 'date', initial: text(bid.bid_bond_expiry) },
    { key: 'risk_summary', label: 'Main risks and how the price covers them', type: 'textarea', initial: text(bid.risk_summary) },
  ]

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {error && <Notice kind="error">{error}</Notice>}
      {warnings.map(w => <Notice key={w} kind="warn">{w}</Notice>)}

      {live && (
        <label style={{ ...small, display: 'block' }}>Stage
          <select aria-label="Stage" value={stages.includes(bid.bid_stage) ? bid.bid_stage : ''} disabled={bid.review_status === 'pending' && draft}
            onChange={e => run('stage', { stage: e.target.value })} style={{ ...input, marginTop: 3 }}>
            {!stages.includes(bid.bid_stage) && <option value="">{label(bid.bid_stage)}</option>}
            {stages.map(s => <option key={s} value={s}>{label(s)}</option>)}
          </select>
        </label>
      )}

      <section style={block}>
        <div style={{ display: 'flex', justifyContent: 'space-between' }}>
          <h4 style={heading}>Bid basis</h4>
          {live && open !== 'basis' && <button type="button" style={btn()} onClick={() => setOpen('basis')}>Edit</button>}
        </div>
        {open === 'basis' ? form(basis, 'Save', 'bid', 'PATCH') : (
          <div style={{ ...small, lineHeight: 1.7 }}>
            <div>Estimate: {bid.estimate_name ? `${bid.estimate_name} · ${money(bid.estimate_cost)} · ${bid.estimate_status}` : 'none linked'}</div>
            <div>Margin {bid.margin_pct == null ? '—' : `${Number(bid.margin_pct)}%`} · Contingency {bid.contingency_pct == null ? '—' : `${Number(bid.contingency_pct)}%`}</div>
            <div>Bid bond: {bid.bid_bond_required ? `${bid.bid_bond_reference ?? 'required, not entered'} · ${money(bid.bid_bond_amount)} · expires ${day(bid.bid_bond_expiry)}` : 'not required'}</div>
            <div>Risks: {bid.risk_summary ?? 'none recorded'}</div>
          </div>
        )}
      </section>

      <section style={block}>
        <h4 style={heading}>Internal review <Status value={bid.review_status} /></h4>
        {(bid.review_notes || bid.reviewed_by_name) && <div style={{ ...small, marginBottom: 8 }}>{[bid.reviewed_by_name, bid.review_notes].filter(Boolean).join(': ')}</div>}
        {live && (bid.review_status === 'not_requested' || bid.review_status === 'rejected') && (
          <><p style={{ ...small, margin: '0 0 8px' }}>{draft ? 'The price, margin, contingency and risks need approval before the bid goes out.' : 'The new price needs approval before it can be awarded.'}</p>
            <button type="button" style={btn('primary')} onClick={() => run('request-review')}>Request review</button></>
        )}
        {live && bid.review_status === 'pending' && (open === 'return'
          ? <FieldForm focus fields={[{ key: 'notes', label: 'What has to change', type: 'textarea', required: true }]} submitLabel="Return bid" onCancel={() => setOpen(null)} onSubmit={body => send('review', { ...body, decision: 'rejected' })} />
          : <span style={{ display: 'flex', gap: 8 }}>
            <button type="button" style={btn('primary')} onClick={() => run('review', { decision: 'approved' })}>Approve price</button>
            <button type="button" style={btn()} onClick={() => setOpen('return')}>Return for changes</button>
          </span>)}
        {draft && bid.review_status === 'approved' && <button type="button" style={btn('primary')} onClick={() => run('submit')}>Submit bid</button>}
      </section>

      {(submitted || bid.offers.length > 0) && (
        <section style={block}>
          <div style={{ display: 'flex', justifyContent: 'space-between' }}>
            <h4 style={heading}>Offers</h4>
            {submitted && open !== 'offer' && <button type="button" style={btn()} onClick={() => setOpen('offer')}>New offer</button>}
          </div>
          {open === 'offer' && form([
            { key: 'amount', label: 'New price ($)', type: 'number', required: true },
            { key: 'margin_pct', label: 'Margin (%)', type: 'number', initial: number(bid.margin_pct) },
            { key: 'notes', label: 'What changed' },
          ], 'Record offer', 'offers')}
          {bid.offers.map(o => <div key={o.id} style={small}>Round {o.round}: <strong style={{ color: 'var(--jarvis-tx)' }}>{money(o.amount)}</strong> · {day(o.created_at)}{o.notes ? ` · ${o.notes}` : ''}</div>)}
        </section>
      )}

      <section style={block}>
        <div style={{ display: 'flex', justifyContent: 'space-between' }}>
          <h4 style={heading}>RFP, addenda and clarifications</h4>
          {open !== 'log' && <button type="button" style={btn()} onClick={() => setOpen('log')}>Add entry</button>}
        </div>
        {open === 'log' && form(LOG_FIELDS, 'Add entry', 'log')}
        {bid.log.length === 0 && open !== 'log' && <div style={small}>Nothing logged yet.</div>}
        {bid.log.map(l => (
          <div key={l.id} style={{ borderBottom: '1px solid var(--jarvis-bd)', padding: '8px 0', fontSize: 12, color: 'var(--jarvis-tx)' }}>
            <strong>{label(l.kind)}{l.reference ? ` ${l.reference}` : ''}:</strong> {l.subject} <Status value={l.status} />
            {l.detail && <div style={small}>{l.detail}</div>}
            {l.due_date && <div style={small}>Reply due {day(l.due_date)}</div>}
            {l.response && <div>Reply: {l.response}</div>}
            {l.status === 'open' && (open === `answer:${l.id}`
              ? form([{ key: 'response', label: 'Reply', type: 'textarea', required: true }], 'Save reply', `log/${l.id}/answer`)
              : <button type="button" style={{ ...btn(), padding: '2px 8px', marginTop: 4 }} onClick={() => setOpen(`answer:${l.id}`)}>Reply</button>)}
          </div>
        ))}
      </section>

      {awardable && (
        <section style={block}>
          <h4 style={heading}>Award</h4>
          {open === 'award' ? form([
            { key: 'project_code', label: 'New project code', required: true },
            { key: 'award_reference', label: 'Letter of award reference', required: true },
            { key: 'contract_value', label: 'Contract value ($)', type: 'number', initial: number(bid.estimated_value) },
            { key: 'contract_type', label: 'Contract type', type: 'select', options: [['lump_sum', 'Lump sum'], ['reimbursable', 'Reimbursable'], ['unit_rate', 'Unit rate'], ['gmp', 'Guaranteed maximum price'], ['ep', 'EP'], ['epc', 'EPC'], ['epcm', 'EPCM']].map(([value, l]) => ({ value: value!, label: l! })) },
            { key: 'planned_start', label: 'Planned start', type: 'date' },
            { key: 'planned_finish', label: 'Planned finish', type: 'date' },
          ], 'Award and create project', 'award') : (
            <><p style={{ ...small, margin: '0 0 8px' }}>Recording the letter of award creates the project{bid.estimate_id ? ' and turns the linked estimate into its budget' : ''}.</p>
              <button type="button" style={btn('primary')} onClick={() => setOpen('award')}>Record award</button></>
          )}
        </section>
      )}

      {bid.project_id && (
        <section style={block}>
          <h4 style={heading}>Contract</h4>
          <div style={{ ...small, lineHeight: 1.7, marginBottom: 8 }}>
            <div>Project: <button type="button" onClick={() => onOpenProject(bid.project_id!)} style={{ background: 'none', border: 'none', padding: 0, color: 'var(--jarvis-ac)', cursor: 'pointer', textDecoration: 'underline', fontSize: 12 }}>{bid.project_code} {bid.project_name}</button></div>
            <div>Letter of award {bid.award_reference} · {money(bid.contract_value)}</div>
            <div>Notice to proceed: {day(bid.ntp_date)}</div>
          </div>
          {!bid.ntp_date && (open === 'ntp'
            ? form([{ key: 'ntp_date', label: 'Notice to proceed date', type: 'date', required: true }], 'Record notice to proceed', 'notice-to-proceed')
            : <button type="button" style={btn('primary')} onClick={() => setOpen('ntp')}>Record notice to proceed</button>)}
        </section>
      )}
    </div>
  )
}
