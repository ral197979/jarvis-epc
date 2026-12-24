/**
 * Closeout: performance guarantees, spare parts / training / manuals, warranties.
 *
 * API: /projects/:id/{performance-guarantees,closeout-items,warranties}
 */
import React from 'react'
import { Noted, ProjectPage, Register, Status, day, label, opts, type Field } from '../registers/ui'

interface Guarantee {
  id: string; parameter: string; unit: string; guaranteed_value: string; direction: 'min' | 'max'; tolerance_pct: string
  measured_value: string | null; test_date: string | null; status: string; limit: number; shortfallPct: number | null; test_conditions: string | null
}
interface Item { id: string; kind: string; description: string; reference: string | null; qty_required: string; qty_delivered: string; due_date: string | null; delivered_on: string | null; received_by: string | null; status: string }
interface Warranty { id: string; item: string; equipment_tag: string | null; provider: string; start_date: string; end_date: string; duration_months: number; terms: string | null; status: string }

const Guarantees = ({ projectId }: { projectId: string }) => (
  <Register<Guarantee>
    path={`/projects/${projectId}/performance-guarantees`} title="Performance guarantees" noun="guarantee"
    empty="No guarantees recorded. Add each output or efficiency figure the contract guarantees."
    fields={[
      { key: 'parameter', label: 'Parameter', required: true },
      { key: 'unit', label: 'Unit', required: true },
      { key: 'guaranteed_value', label: 'Guaranteed value', type: 'number', required: true },
      { key: 'direction', label: 'Must be', type: 'select', required: true, options: [{ value: 'min', label: 'At least' }, { value: 'max', label: 'At most' }] },
      { key: 'tolerance_pct', label: 'Tolerance (%)', type: 'number' },
    ]}
    columns={[
      { header: 'Parameter', cell: g => g.parameter },
      { header: 'Guaranteed', cell: g => `${g.direction === 'min' ? '≥' : '≤'} ${Number(g.guaranteed_value)} ${g.unit}` },
      { header: 'Limit with tolerance', cell: g => `${g.limit} ${g.unit}` },
      { header: 'Measured', cell: g => g.measured_value == null ? '—' : <Noted value={`${Number(g.measured_value)} ${g.unit} on ${day(g.test_date)}`} notes={[g.test_conditions]} /> },
      { header: 'Result', cell: g => <><Status value={g.status} />{g.shortfallPct != null && ` missed by ${g.shortfallPct}%`}</> },
    ]}
    actions={[{
      label: 'Record test', show: () => true, method: 'PATCH', path: g => `/performance-guarantees/${g.id}`,
      fields: g => [
        { key: 'measured_value', label: `Measured (${g.unit})`, type: 'number', required: true },
        { key: 'test_date', label: 'Test date', type: 'date', required: true },
        { key: 'test_conditions', label: 'Test conditions', type: 'textarea' },
      ],
    }, { label: 'Remove', danger: true, show: g => g.measured_value == null, method: 'DELETE', path: g => `/performance-guarantees/${g.id}`, fields: () => [] }]} />
)

const deliveryFields = (i: Item): Field[] => [
  { key: 'qty_delivered', label: `Total delivered so far (of ${Number(i.qty_required)})`, type: 'number', required: true, initial: Number(i.qty_delivered) ? String(Number(i.qty_delivered)) : '' },
  { key: 'delivered_on', label: 'Date of this delivery', type: 'date', required: true, initial: i.delivered_on ?? '' },
  { key: 'received_by', label: 'Received by', required: true, initial: i.received_by ?? '' },
]

const Items = ({ projectId }: { projectId: string }) => (
  <Register<Item>
    path={`/projects/${projectId}/closeout-items`} title="Spare parts, training and manuals" noun="item"
    empty="Nothing listed yet. Add the spare parts, training sessions and manuals the contract requires."
    fields={[
      { key: 'kind', label: 'Type', type: 'select', required: true, options: opts(['spare_part', 'training', 'manual']) },
      { key: 'description', label: 'Description', required: true },
      { key: 'reference', label: 'Part or document number' },
      { key: 'qty_required', label: 'Quantity required', type: 'number', initial: '1' },
      { key: 'due_date', label: 'Due', type: 'date' },
    ]}
    columns={[
      { header: 'Type', cell: i => label(i.kind) },
      { header: 'Description', cell: i => i.description },
      { header: 'Reference', cell: i => i.reference ?? '—' },
      { header: 'Delivered', cell: i => <Noted value={`${Number(i.qty_delivered)} of ${Number(i.qty_required)}`} notes={[i.delivered_on && `Latest ${day(i.delivered_on)}`, i.received_by && `Received by ${i.received_by}`]} /> },
      { header: 'Due', cell: i => day(i.due_date) },
      { header: 'Status', cell: i => <Status value={i.status} /> },
    ]}
    actions={[{
      label: 'Record delivery', show: i => i.status !== 'complete', method: 'PATCH', path: i => `/closeout-items/${i.id}`, fields: deliveryFields,
    }, {
      label: 'Correct delivery', show: i => i.status === 'complete', method: 'PATCH', path: i => `/closeout-items/${i.id}`, fields: deliveryFields,
    }, { label: 'Remove', danger: true, show: i => Number(i.qty_delivered) === 0, method: 'DELETE', path: i => `/closeout-items/${i.id}`, fields: () => [] }]} />
)

const Warranties = ({ projectId }: { projectId: string }) => (
  <Register<Warranty>
    path={`/projects/${projectId}/warranties`} title="Warranties" noun="warranty"
    empty="No warranties recorded. The period usually starts at substantial completion."
    fields={[
      { key: 'item', label: 'Equipment or work covered', required: true },
      { key: 'equipment_tag', label: 'Tag' },
      { key: 'provider', label: 'Warranted by', required: true },
      { key: 'start_date', label: 'Starts', type: 'date', required: true },
      { key: 'duration_months', label: 'Months', type: 'number', required: true, initial: '12' },
      { key: 'terms', label: 'Terms', type: 'textarea' },
    ]}
    columns={[
      { header: 'Covered', cell: w => <Noted value={w.item} notes={[w.terms]} /> },
      { header: 'Tag', cell: w => w.equipment_tag ?? '—' },
      { header: 'Warranted by', cell: w => w.provider },
      { header: 'Starts', cell: w => day(w.start_date) },
      { header: 'Ends', cell: w => day(w.end_date) },
      { header: 'Status', cell: w => <Status value={w.status} /> },
    ]}
    actions={[{ label: 'Remove', danger: true, show: () => true, method: 'DELETE', path: w => `/warranties/${w.id}`, fields: () => [] }]} />
)

const TABS = [{ id: 'guarantees', label: 'Performance guarantees' }, { id: 'items', label: 'Spares, training, manuals' }, { id: 'warranties', label: 'Warranties' }] as const

export default function CloseoutView() {
  return (
    <ProjectPage title="Closeout" subtitle="Prove performance, hand over what the contract requires, and track warranty periods." tabs={TABS}>
      {(projectId, tab) => tab === 'guarantees' ? <Guarantees key={projectId} projectId={projectId} />
        : tab === 'items' ? <Items key={projectId} projectId={projectId} />
        : <Warranties key={projectId} projectId={projectId} />}
    </ProjectPage>
  )
}
