/**
 * The EPC lifecycle screens against a fake API that answers with the shapes the
 * real routes return. The rules themselves are proven against a real database in
 * api/__tests__/epcLifecycleIntegration.test.ts; this file proves a person can
 * reach them, and is told why when the server refuses.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import React from 'react'
import { toBody, type Field } from '../../components/registers/ui'
import { RfqPanel } from '../../components/sourcing/RfqPanel'
import SourcingView from '../../components/sourcing/SourcingView'
import EstimatingView from '../../components/estimating/EstimatingView'
import { BidPanel } from '../../components/proposals/BidPanel'
import { WorkControl } from '../../components/safety/WorkControl'
import { FieldForm, Register } from '../../components/registers/ui'
import { api, apiList, errorText } from '../../components/registers/api'
import HazopView from '../../components/hazop/HazopView'
import CloseoutView from '../../components/closeout/CloseoutView'
import ContractAdminView from '../../components/contractAdmin/ContractAdminView'

type Reply = { status?: number; body: unknown }
let routes: Record<string, Reply | (() => Reply)>
let calls: { method: string; path: string; body: unknown }[]

beforeEach(() => {
  routes = {}; calls = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? 'GET', path = String(url).replace('/api/v1', '')
    calls.push({ method, path, body: init?.body ? JSON.parse(init.body) : undefined })
    const hit = routes[`${method} ${path}`]
    const reply = typeof hit === 'function' ? hit() : hit ?? { status: 404, body: { error: 'not_found' } }
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200 })
  }))
})
afterEach(() => vi.unstubAllGlobals())
const sent = (method: string, path: string) => calls.find(c => c.method === method && c.path === path)?.body

describe('toBody', () => {
  const fields: Field[] = [
    { key: 'n', label: 'N', type: 'number' }, { key: 'yn', label: 'YN', type: 'yesno' }, { key: 'old', label: 'Old', initial: 'was' }, { key: 'c', label: 'C', type: 'checkbox' },
  ]
  it('leaves out what was not entered, and clears what was removed', () => {
    expect(toBody(fields, { n: '', yn: '', old: '', c: 'false' })).toEqual({ old: null, c: false })
    expect(toBody(fields, { n: '0', yn: 'false', old: 'now', c: 'true' })).toEqual({ n: 0, yn: false, old: 'now', c: true })
  })
})

describe('api', () => {
  it('reads every page of a long list', async () => {
    routes['GET /vendors?limit=100'] = { body: { data: [{ id: '1' }], meta: { pages: 3 } } }
    routes['GET /vendors?limit=100&page=2'] = { body: { data: [{ id: '2' }], meta: { pages: 3 } } }
    routes['GET /vendors?limit=100&page=3'] = { body: { data: [{ id: '3' }], meta: { pages: 3 } } }
    expect((await apiList<{ id: string }>('/vendors?limit=100')).map(v => v.id)).toEqual(['1', '2', '3'])
  })

  it('says the session ended when a save has no token to send', async () => {
    routes['POST /x'] = { status: 403, body: { error: 'csrf_validation_failed', message: 'CSRF token missing or invalid.' } }
    routes['GET /x'] = { status: 401, body: { error: 'unauthenticated' } }
    const said = async (method: string) => errorText(await api('/x', { method }).then(() => null, (e: unknown) => e))
    expect(await said('POST')).toBe(await said('GET'))
    expect(await said('POST')).not.toMatch(/CSRF/)
  })
})

describe('FieldForm', () => {
  const show = (fields: Field[]) => {
    const onSubmit = vi.fn(async () => undefined)
    render(<FieldForm focus fields={fields} submitLabel="Save" onSubmit={onSubmit} onCancel={vi.fn()} />)
    return onSubmit
  }

  it('leaves a required choice unmade, and refuses to save until someone makes it', async () => {
    const onSubmit = show([{ key: 'result', label: 'Result', type: 'select', required: true, options: [{ value: 'pass', label: 'Pass' }, { value: 'fail', label: 'Fail' }] }])
    const result = screen.getByLabelText(/^Result/) as HTMLSelectElement
    expect(result.value).toBe('')
    expect(document.activeElement).toBe(result)
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect((await screen.findByRole('alert')).textContent).toBe('Still needed: Result')
    expect(onSubmit).not.toHaveBeenCalled()
    fireEvent.change(result, { target: { value: 'fail' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ result: 'fail' }))
  })

  it('refuses a number the browser cannot read instead of dropping it', async () => {
    const onSubmit = show([{ key: 'amount', label: 'Amount', type: 'number' }])
    Object.defineProperty(screen.getByLabelText('Amount'), 'validity', { value: { badInput: true } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect((await screen.findByRole('alert')).textContent).toMatch(/Amount is not a valid number/)
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('starts a bare confirmation on Cancel', () => {
    show([])
    expect(document.activeElement?.textContent).toBe('Cancel')
  })
})

it('Register sends a one-click action once, however often it is clicked', async () => {
  routes['GET /things'] = { body: { data: [{ id: 't1', name: 'Pump' }] } }
  routes['POST /things/t1/go'] = { body: { data: {} } }
  render(<Register<{ id: string; name: string }> path="/things" title="Things" empty="None" columns={[{ header: 'Name', cell: t => t.name }]}
    actions={[{ label: 'Go', show: () => true, path: t => `/things/${t.id}/go` }]} />)
  const go = await screen.findByRole('button', { name: 'Go' })
  fireEvent.click(go); fireEvent.click(go)
  await waitFor(() => expect(calls.filter(c => c.path === '/things')).toHaveLength(2))
  expect(calls.filter(c => c.method === 'POST')).toHaveLength(1)
})

// ─── Sourcing ─────────────────────────────────────────────────────────────────

const bid = (o: object) => ({
  id: 'b1', vendor_id: 'v1', vendor_name: 'Ariel', status: 'pending', current_amount: '850000', leveled_price: 850000, price_rank: null, compliant: null, compliance_notes: null,
  technical_score: null, delivery_weeks: 30, exclusions: null, notes: null, ranking: null, late: false, prequalification: null, prequalification_expired: null, offers: [], leveling: [], ...o,
})
const evaluation = (status: string, bids: object[]) => ({ body: { data: { package: { status, title: 'Compressors', package_type: 'equipment', budget_amount: '900000', rescinded_reason: null }, bids } } })
const openPackage = async (status: string, bids: object[]) => {
  routes['GET /projects/p1/bid-packages'] = { body: { bidPackages: [{ id: 'k1', pkgNumber: 1, title: 'Compressors', status, packageType: 'equipment', budgetAmount: 900000, bidDueDate: null, requiredOnSite: null, longLead: true, submissionCount: bids.length }] } }
  routes['GET /bid-packages/k1/evaluation'] = evaluation(status, bids)
  routes['GET /vendors?limit=100'] = { body: { data: [{ id: 'v1', name: 'Ariel', status: 'active' }, { id: 'v2', name: 'Bluebonnet', status: 'active' }] } }
  render(<RfqPanel projectId="p1" />)
  fireEvent.click(await screen.findByText('BP-001'))
  return within(await screen.findByRole('region', { name: 'Bid evaluation' }))
}

describe('RfqPanel', () => {
  it('enters a bid, offering only vendors who have not bid yet', async () => {
    const panel = await openPackage('issued', [bid({})])
    routes['POST /bid-packages/k1/submissions'] = { status: 201, body: { data: { id: 'b2' } } }
    fireEvent.click(panel.getByRole('button', { name: 'Enter bid' }))
    const vendor = await panel.findByLabelText(/^Vendor/)
    await waitFor(() => expect(within(vendor).queryByText('Bluebonnet')).toBeTruthy())
    expect(within(vendor).queryByText('Ariel')).toBeNull()
    fireEvent.change(vendor, { target: { value: 'v2' } })
    fireEvent.change(panel.getByLabelText(/Quoted price/), { target: { value: '820000' } })
    fireEvent.click(panel.getByRole('button', { name: 'Save bid' }))
    await waitFor(() => expect(sent('POST', '/bid-packages/k1/submissions')).toEqual({ vendorId: 'v2', bidAmount: 820000 }))
    expect(panel.queryByRole('button', { name: 'Evaluate' }), 'bids stay sealed while bidding is open').toBeNull()
  })

  it('offers an award only for a compliant bid, and reports what it created', async () => {
    const panel = await openPackage('closed', [bid({ compliant: true, price_rank: 1 }), bid({ id: 'b2', vendor_id: 'v2', vendor_name: 'Bluebonnet' })])
    routes['POST /bid-submissions/b1/award'] = { status: 201, body: { data: { subcontract: null, purchaseOrder: { po_number: 'A-01-PO-001' }, warnings: ['Ariel has not been prequalified.'] } } }
    expect(panel.getAllByRole('button', { name: 'Award' })).toHaveLength(1)
    fireEvent.click(panel.getByRole('button', { name: 'Award' }))
    fireEvent.click(panel.getByRole('button', { name: 'Award and create purchase order' }))
    expect(await panel.findByText(/Created purchase order A-01-PO-001/)).toBeTruthy()
    expect(panel.getByText('Ariel has not been prequalified.')).toBeTruthy()
  })

  it('corrects a bid while bidding is open, and shows what was written about it', async () => {
    const panel = await openPackage('issued', [bid({ notes: 'Freight included', exclusions: 'Spares' })])
    routes['POST /bid-packages/k1/submissions'] = { status: 201, body: { data: { id: 'b1' } } }
    expect(panel.getByText('Notes: Freight included')).toBeTruthy()
    fireEvent.click(panel.getByRole('button', { name: 'Correct' }))
    fireEvent.change(panel.getByLabelText(/new price/), { target: { value: 'false' } })
    fireEvent.change(panel.getByLabelText(/Quoted price/), { target: { value: '805000' } })
    fireEvent.click(panel.getByRole('button', { name: 'Save bid' }))
    await waitFor(() => expect(sent('POST', '/bid-packages/k1/submissions')).toEqual({ vendorId: 'v1', revised: false, bidAmount: 805000, deliveryWeeks: 30, exclusions: 'Spares', notes: 'Freight included' }))
  })

  it('edits a package that is still open', async () => {
    await openPackage('issued', [])
    routes['PATCH /bid-packages/k1'] = { body: { data: {} } }
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    expect(screen.queryByLabelText(/^What you are buying/), 'what is bought is chosen once').toBeNull()
    fireEvent.change(screen.getByLabelText(/^Budget/), { target: { value: '950000' } })
    fireEvent.click(screen.getAllByRole('button', { name: 'Edit' }).at(0)!)
    await waitFor(() => expect(sent('PATCH', '/bid-packages/k1')).toMatchObject({ title: 'Compressors', budgetAmount: 950000, longLead: true }))
  })

  it('shows the reason when the server refuses', async () => {
    const panel = await openPackage('issued', [])
    routes['POST /bid-packages/k1/close'] = { status: 409, body: { error: 'Bid package is not issued' } }
    fireEvent.click(panel.getByRole('button', { name: 'Close bidding' }))
    expect((await panel.findByRole('alert')).textContent).toBe('Bid package is not issued')
  })
})

describe('SourcingView purchase orders', () => {
  it('raises an order against the selected project and shows what blocks its milestones', async () => {
    routes['GET /projects?limit=100'] = { body: { data: [{ id: 'p1', name: 'Station' }] } }
    routes['GET /projects/p1/bid-packages'] = { body: { bidPackages: [] } }
    routes['GET /vendors?limit=100'] = { body: { data: [{ id: 'v1', name: 'Ariel', status: 'active' }] } }
    routes['GET /purchase-orders?project_id=p1&limit=100'] = { body: { data: [{ id: 'o1', po_number: 'PO-9', title: 'Pumps', vendor_name: 'Ariel', status: 'issued', total_amount: '100', required_date: null, delivery_date: null, long_lead: false }] } }
    routes['POST /purchase-orders'] = { status: 201, body: { data: {} } }
    const m = (kind: string, o: object) => ({ id: kind, kind, planned_date: null, forecast_date: null, actual_date: null, result: null, notes: null, history: [], late: false, blocked_by: null, ...o })
    routes['GET /purchase-orders/o1/milestones'] = { body: { data: [m('fat', { actual_date: '2026-05-01', result: 'fail' }), m('ready_to_ship', { blocked_by: 'The factory acceptance test failed.' })] } }
    render(<SourcingView />)
    fireEvent.click(await screen.findByRole('tab', { name: 'Purchase orders' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Add order' }))
    await waitFor(() => expect(within(screen.getByLabelText(/^Vendor/)).queryByText('Ariel')).toBeTruthy())
    fireEvent.change(screen.getByLabelText(/^PO number/), { target: { value: 'PO-10' } })
    fireEvent.change(screen.getByLabelText(/^Title/), { target: { value: 'Valves' } })
    fireEvent.change(screen.getByLabelText(/^Vendor/), { target: { value: 'v1' } })
    fireEvent.change(screen.getByLabelText(/^Subtotal/), { target: { value: '5000' } })
    fireEvent.click(screen.getAllByRole('button', { name: 'Add order' }).at(-1)!)
    await waitFor(() => expect(sent('POST', '/purchase-orders')).toMatchObject({ project_id: 'p1', vendor_id: 'v1', subtotal: 5000 }))

    fireEvent.click(await screen.findByText('PO-9'))
    const plan = within(await screen.findByRole('region', { name: /Expediting/ }))
    expect(await plan.findByText('The factory acceptance test failed.')).toBeTruthy()
    expect(plan.getByRole('button', { name: 'Record test' })).toBeTruthy()
    expect(plan.queryByRole('button', { name: 'Record' }), 'a blocked step cannot be recorded').toBeNull()
  })

  it('corrects only the last recorded step, and undoes a part delivery', async () => {
    const order = (status: string) => ({ body: { data: [{ id: 'o1', po_number: 'PO-9', title: 'Pumps', vendor_name: 'Ariel', status, subtotal: '90', tax_amount: '10', total_amount: '100', required_date: null, delivery_date: null, long_lead: false, bid_submission_id: null, shipping_to: 'Gate 4', notes: null }] } })
    routes['GET /projects?limit=100'] = { body: { data: [{ id: 'p1', name: 'Station' }] } }
    routes['GET /projects/p1/bid-packages'] = { body: { bidPackages: [] } }
    routes['GET /vendors?limit=100'] = { body: { data: [] } }
    routes['GET /purchase-orders?project_id=p1&limit=100'] = order('partial_delivery')
    routes['GET /purchase-orders/o1'] = { body: { data: order('issued').body.data[0] } }
    routes['POST /purchase-orders/o1/issue'] = { body: { data: {} } }
    routes['PATCH /purchase-orders/o1/milestones/material_received'] = { body: { data: {} } }
    const m = (kind: string, actual_date: string | null) => ({ id: kind, kind, planned_date: null, forecast_date: null, actual_date, result: null, notes: null, history: [], late: false, blocked_by: null })
    routes['GET /purchase-orders/o1/milestones'] = { body: { data: [m('drawings_approved', '2026-04-01'), m('material_received', '2026-05-01'), m('shipped', null)] } }
    render(<SourcingView />)
    fireEvent.click(await screen.findByRole('tab', { name: 'Purchase orders' }))
    fireEvent.click(await screen.findByText('PO-9'))
    expect(screen.getByText('Ship to Gate 4')).toBeTruthy()
    const plan = within(await screen.findByRole('region', { name: /Expediting/ }))
    expect(await plan.findAllByRole('button', { name: 'Correct' })).toHaveLength(1)
    fireEvent.click(plan.getByRole('button', { name: 'Correct' }))
    fireEvent.change(plan.getByLabelText(/Date it happened/), { target: { value: '2026-05-03' } })
    fireEvent.click(plan.getAllByRole('button', { name: 'Correct' })[0]!)
    await waitFor(() => expect(sent('PATCH', '/purchase-orders/o1/milestones/material_received')).toEqual({ actual_date: '2026-05-03' }))

    fireEvent.click(screen.getByRole('button', { name: 'Undo part delivery' }))
    expect(sent('POST', '/purchase-orders/o1/issue'), 'asks first').toBeUndefined()
    fireEvent.click(screen.getAllByRole('button', { name: 'Undo part delivery' })[0]!)
    await waitFor(() => expect(sent('POST', '/purchase-orders/o1/issue')).toEqual({ undo: true }))
  })
})

// ─── Estimating ───────────────────────────────────────────────────────────────

it('EstimatingView adds a priced line, and locks an approved estimate', async () => {
  const detail = (status: string) => ({ body: { data: { estimate: { id: 'e1', name: 'Station', status, total_cost: '110', contingency_pct: '10', contingency_amount: '10', subtotal_material: '100', subtotal_labor: '0', subtotal_equipment: '0', subtotal_cost: '100' }, lines: [{ id: 'l1', csi_section: null, description: 'Pipe', quantity: '10', unit: 'm', extended_material: '100', extended_labor: '0', extended_equipment: '0', line_total: '100' }] } } })
  routes['GET /estimates'] = { body: { data: [{ id: 'e1', name: 'Station', status: 'draft', total_cost: '110', created_at: '2026-01-01' }] } }
  routes['GET /estimates/e1'] = detail('draft')
  routes['POST /estimates/e1/lines'] = { status: 201, body: { data: {} } }
  render(<EstimatingView />)
  fireEvent.click(await screen.findByText('Station'))
  fireEvent.click(await screen.findByRole('button', { name: 'Add line' }))
  for (const [l, v] of [[/^Description/, 'Fittings'], [/^Quantity/, '4'], [/^Unit \*?$|^Unit$/, 'ea'], [/^Material per unit/, '25']] as const) fireEvent.change(screen.getByLabelText(l), { target: { value: v } })
  fireEvent.click(screen.getAllByRole('button', { name: 'Add line' }).at(-1)!)
  await waitFor(() => expect(sent('POST', '/estimates/e1/lines')).toEqual({ lines: [{ unit_material: 25, unit_labor: 0, unit_equipment: 0, description: 'Fittings', quantity: 4, unit: 'ea' }] }))
  routes['PATCH /estimates/e1'] = { body: { data: {} } }
  fireEvent.click(screen.getByRole('button', { name: 'Edit name and contingency' }))
  fireEvent.change(screen.getByLabelText(/^Contingency/), { target: { value: '12' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(sent('PATCH', '/estimates/e1')).toEqual({ name: 'Station', contingency_pct: 12 }))
  routes['GET /estimates/e1'] = detail('approved')
  routes['POST /estimates/e1/approve'] = { body: { data: {} } }
  fireEvent.click(screen.getByRole('button', { name: 'Approve estimate' }))
  expect(await screen.findByText(/its lines are fixed/)).toBeTruthy()
  expect(screen.queryByRole('button', { name: /Remove/ })).toBeNull()
})

// ─── Bid lifecycle ────────────────────────────────────────────────────────────

describe('BidPanel', () => {
  const state = (o: object) => ({ body: { data: {
    id: 'q1', status: 'draft', bid_stage: 'estimating', estimated_value: '1000', estimate_id: null, estimate_name: null, estimate_status: null, estimate_cost: null, contingency_pct: null, margin_pct: null, risk_summary: null,
    review_status: 'not_requested', review_notes: null, reviewed_by_name: null, bid_bond_required: false, bid_bond_amount: null, bid_bond_reference: null, bid_bond_expiry: null, award_reference: null, contract_value: null, ntp_date: null,
    project_id: null, project_code: null, project_name: null, log: [], offers: [], ...o } } })
  const show = (o: object, onOpenProject = vi.fn()) => {
    routes['GET /estimates'] ??= { body: { data: [] } }
    routes['GET /proposals/q1/bid'] = state(o)
    render(<BidPanel proposalId="q1" onChanged={vi.fn()} onOpenProject={onOpenProject} />)
    return onOpenProject
  }

  it('says what is missing before a review, and offers no way to submit or award', async () => {
    show({})
    routes['POST /proposals/q1/request-review'] = { status: 409, body: { error: 'conflict', message: 'Enter a margin before asking for the review.' } }
    fireEvent.click(await screen.findByRole('button', { name: 'Request review' }))
    expect((await screen.findByRole('alert')).textContent).toBe('Enter a margin before asking for the review.')
    expect(screen.queryByRole('button', { name: 'Submit bid' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Record award' })).toBeNull()
  })

  it('lets a submitted bid fill in a margin that was never entered, but not change one that was reviewed', async () => {
    show({ status: 'submitted', contingency_pct: '5' })
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    expect(screen.getByLabelText(/^Margin/)).toBeTruthy()
    expect(screen.queryByLabelText(/^Contingency/)).toBeNull()
  })

  it('offers no price approval on a bid that has already been lost', async () => {
    show({ status: 'lost', review_status: 'pending' })
    expect(await screen.findByText(/Internal review/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Approve price' })).toBeNull()
  })

  it('awards a reviewed bid and links to the project it created', async () => {
    const open = show({ status: 'submitted', bid_stage: 'negotiation', review_status: 'approved' })
    routes['POST /proposals/q1/award'] = () => {
      routes['GET /proposals/q1/bid'] = state({ status: 'won', review_status: 'approved', project_id: 'p9', project_code: 'CS-100', project_name: 'Station', award_reference: 'LOA-1', contract_value: '1000' })
      return { status: 201, body: { data: { warnings: ['No estimate is linked, so the project has no budget yet.'] } } }
    }
    fireEvent.click(await screen.findByRole('button', { name: 'Record award' }))
    fireEvent.change(screen.getByLabelText(/^New project code/), { target: { value: 'CS-100' } })
    fireEvent.change(screen.getByLabelText(/^Letter of award reference/), { target: { value: 'LOA-1' } })
    fireEvent.click(screen.getByRole('button', { name: 'Award and create project' }))
    fireEvent.click(await screen.findByRole('button', { name: /CS-100/ }))
    expect(open).toHaveBeenCalledWith('p9')
    expect(sent('POST', '/proposals/q1/award')).toEqual({ project_code: 'CS-100', award_reference: 'LOA-1', contract_value: 1000 })
    expect(screen.getByText(/no budget yet/)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Record notice to proceed' })).toBeTruthy()
  })
})

// ─── Safety ───────────────────────────────────────────────────────────────────

it('WorkControl asks for a JHA before a permit can be requested', async () => {
  routes['GET /projects/p1/safety/jhas'] = { body: { data: [] } }
  routes['GET /projects/p1/safety/permits'] = { body: { data: [] } }
  render(<WorkControl projectId="p1" tab="permits" />)
  expect(await screen.findByText(/Create one under JHAs first/)).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Add permit' })).toBeNull()
})

it('WorkControl removes a step from a draft JHA, and closes the step form when another JHA is chosen', async () => {
  const jha = (id: string, task: string) => ({ id, task, location: null, work_date: null, supervisor: null, status: 'draft', approved_by_name: null, steps: [{ id: `s-${id}`, step: `Lift ${id}`, hazard: 'Dropped load', control: 'Exclusion zone' }] })
  routes['GET /projects/p1/safety/jhas'] = { body: { data: [jha('j1', 'Set skid'), jha('j2', 'Weld pipe')] } }
  routes['DELETE /safety/jhas/j2/steps/s-j2'] = { body: { data: {} } }
  render(<WorkControl projectId="p1" tab="jhas" />)
  fireEvent.click(await screen.findByText('Set skid'))
  fireEvent.click(await screen.findByRole('button', { name: 'Add step' }))
  fireEvent.click(screen.getByText('Weld pipe'))
  expect(screen.queryByLabelText(/^Step of the work/), 'a half-written step must not land on another JHA').toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Remove step Lift j2' }))
  await waitFor(() => expect(calls.some(c => c.method === 'DELETE' && c.path === '/safety/jhas/j2/steps/s-j2')).toBe(true))
})

// ─── HAZOP, closeout and contract admin ───────────────────────────────────────

describe('registers that correct what was entered', () => {
  beforeEach(() => { routes['GET /projects?limit=100'] = { body: { data: [{ id: 'p1', name: 'Station' }] } } })

  it('HAZOP shows the safeguards and reassigns an open recommendation', async () => {
    routes['GET /projects/p1/hazop-studies'] = { body: { data: [{ id: 'h1', title: 'Unit 1', study_date: null, facilitator: null, participants: 'Process, operations', item_count: 1, open_recommendations: 1 }] } }
    routes['GET /hazop-studies/h1/items'] = { body: { data: [{ id: 'i1', node: 'V-100', parameter: 'pressure', deviation: 'more', cause: 'Blocked outlet', consequence: 'Rupture', safeguards: 'PSV-101', severity: 5, likelihood: 2, recommendation: 'Add a trip', action_owner: 'Lee', due_date: '2026-05-01', status: 'open', resolution: null }] } }
    routes['PATCH /hazop-items/i1'] = { body: { data: {} } }
    render(<HazopView />)
    fireEvent.click(await screen.findByText('Unit 1'))
    expect(await screen.findByText('Safeguards: PSV-101')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Reassign' }))
    fireEvent.change(screen.getByLabelText(/^Due/), { target: { value: '2026-06-01' } })
    fireEvent.click(screen.getAllByRole('button', { name: 'Reassign' })[0]!)
    await waitFor(() => expect(sent('PATCH', '/hazop-items/i1')).toEqual({ action_owner: 'Lee', due_date: '2026-06-01' }))
  })

  it('Closeout never fills in a delivery, corrects one that is complete, and removes an untested guarantee after asking', async () => {
    routes['GET /projects/p1/performance-guarantees'] = { body: { data: [{ id: 'g1', parameter: 'Output', unit: 'MW', guaranteed_value: '50', direction: 'min', tolerance_pct: '0', measured_value: null, test_date: null, status: 'pending', limit: 50, shortfallPct: null, test_conditions: null }] } }
    const item = (id: string, delivered: string, status: string) => ({ id, kind: 'spare_part', description: `Seal ${id}`, reference: null, qty_required: '6', qty_delivered: delivered, due_date: null, delivered_on: null, received_by: null, status })
    routes['GET /projects/p1/closeout-items'] = { body: { data: [item('c1', '0', 'open'), item('c2', '6', 'complete')] } }
    routes['DELETE /performance-guarantees/g1'] = { body: { data: {} } }
    render(<CloseoutView />)
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }))
    expect(calls.some(c => c.method === 'DELETE')).toBe(false)
    fireEvent.click(screen.getAllByRole('button', { name: 'Remove' })[0]!)
    await waitFor(() => expect(calls.some(c => c.method === 'DELETE' && c.path === '/performance-guarantees/g1')).toBe(true))
    fireEvent.click(screen.getByRole('tab', { name: 'Spares, training, manuals' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Record delivery' }))
    expect((screen.getByLabelText(/^Total delivered/) as HTMLInputElement).value).toBe('')
    expect(screen.getByRole('button', { name: 'Correct delivery' })).toBeTruthy()
    expect(screen.getAllByRole('button', { name: 'Remove' }), 'a delivered item stays').toHaveLength(1)
  })

  it('Contract admin links a settlement to its change order, and asks before releasing a bond', async () => {
    routes['GET /projects/p1/securities'] = { body: { data: [{ id: 's1', kind: 'performance_bond', provider: 'Lone Star Surety', reference: 'B-1', amount: '100', effective_date: '2026-01-01', expiry_date: null, status: 'active', notes: null }] } }
    routes['GET /projects/p1/claims'] = { body: { data: [{ id: 'c1', claim_no: 1, direction: 'to_owner', category: 'delay', title: 'Late access', event_date: '2026-02-01', notice_due: null, notice_date: '2026-02-03', notice_late: false, amount_claimed: '5000', days_claimed: 8, status: 'submitted', settled_amount: null, settled_days: null, description: 'Gate closed', decision_notes: null, change_order_number: null }] } }
    routes['GET /projects/p1/change-orders?limit=200'] = { body: { items: [{ id: 'co1', coNumber: 4, title: 'Access delay' }], total: 1 } }
    routes['POST /claims/c1/settle'] = { body: { data: {} } }
    render(<ContractAdminView />)
    fireEvent.click(await screen.findByRole('button', { name: 'Release' }))
    expect(calls.some(c => c.method === 'POST')).toBe(false)
    fireEvent.click(screen.getByRole('tab', { name: 'Claims' }))
    expect(await screen.findByText('Gate closed')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Settle' }))
    fireEvent.change(screen.getByLabelText(/^Change order/), { target: { value: 'co1' } })
    fireEvent.change(screen.getByLabelText(/^Basis of settlement/), { target: { value: 'Agreed at meeting 12' } })
    fireEvent.click(screen.getAllByRole('button', { name: 'Settle' })[0]!)
    await waitFor(() => expect(sent('POST', '/claims/c1/settle')).toEqual({ settled_amount: 5000, settled_days: 8, change_order_id: 'co1', decision_notes: 'Agreed at meeting 12' }))
  })
})
