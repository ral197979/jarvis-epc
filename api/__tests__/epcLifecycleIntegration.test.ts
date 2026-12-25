/**
 * The EPC lifecycle against a REAL PostgreSQL and the REAL routers: bid to award,
 * RFQ to delivery, HAZOP to IFC, work control, closeout, claims and delay damages.
 *
 * Only the JWT layer is stubbed. Row-level security is the control under test, so
 * the app connection must be the non-owner `jarvis_app` role. Skipped unless the
 * database variables are set; see accountingBoundaryIntegration.test.ts for how CI
 * proves it ran.
 *
 * Every run uses its own tenants, so nothing needs cleaning up between runs.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import express, { type Express } from 'express'
import request from 'supertest'

const IT_URL     = process.env['ACCOUNTING_IT_DATABASE_URL']
const IT_URL_APP = process.env['ACCOUNTING_IT_DATABASE_URL_APP']

interface Caller { id: string; tenantId: string; role: string }
vi.mock('../auth', () => ({
  requireAuth: (req: Record<string, unknown>, _res: unknown, next: () => void) => {
    const c = (globalThis as Record<string, unknown>)['__epcCaller'] as Caller
    req['auth'] = { sub: c.id, tid: c.tenantId, role: c.role, jti: 'it' }
    next()
  },
  requireRole: () => (_r: unknown, _s: unknown, n: () => void) => n(),
}))

const run = randomUUID().slice(0, 8)
const A = randomUUID(), B = randomUUID()
const users = {
  ownerA:   { id: randomUUID(), tenantId: A, role: 'owner' },
  buyerA:   { id: randomUUID(), tenantId: A, role: 'procurement' },   // on the project team
  outsideA: { id: randomUUID(), tenantId: A, role: 'procurement' },   // same tenant, not on the project
  ownerB:   { id: randomUUID(), tenantId: B, role: 'owner' },
} satisfies Record<string, Caller>
const PROJECT_A = randomUUID(), PROJECT_B = randomUUID()
const today = new Date().toISOString().slice(0, 10)
const shift = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10)

const describeIt = IT_URL ? describe : describe.skip

describeIt('EPC lifecycle, against a real database', () => {
  let app: Express
  let query: (t: string, v?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>
  let closePools: () => Promise<void>

  const as = (c: Caller) => { (globalThis as Record<string, unknown>)['__epcCaller'] = c }
  const send = (method: 'post' | 'patch' | 'put', path: string, body: object = {}) => request(app)[method](`/api/v1${path}`).send(body)
  const post = (path: string, body?: object) => send('post', path, body)
  const get  = (path: string) => request(app).get(`/api/v1${path}`)
  /** Fails with the server's own message, so a broken setup step names itself. */
  const ok = async (r: PromiseLike<request.Response>) => {
    const res = await r
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300)
    return res.body as Record<string, any>
  }

  beforeAll(async () => {
    process.env['DATABASE_URL']     = IT_URL
    process.env['DATABASE_URL_APP'] = IT_URL_APP ?? IT_URL
    const pool = await import('../db/pool')
    query = pool.query as never
    closePools = async () => { try { await pool.pool.end() } catch { /* already closed */ } }

    const { requireAuth } = await import('../auth')
    const { requireTenant } = await import('../middleware/tenant')
    app = express()
    app.use(express.json())
    app.use('/api/v1', requireAuth as never, requireTenant() as never)
    const procurement = await import('../routes/procurement')
    app.use('/api/v1/vendors', procurement.vendorsRouter as never)
    app.use('/api/v1/purchase-orders', procurement.purchaseOrdersRouter as never)
    for (const load of [
      import('../routes/proposals'), import('../routes/estimating'), import('../routes/subcontracts'), import('../routes/hazop'), import('../routes/drawings'),
      import('../routes/safety'), import('../routes/closeout'), import('../routes/contractAdmin'), import('../routes/commitments'),
    ]) {
      const mod = await load as Record<string, unknown>
      const router = mod['default'] ?? Object.entries(mod).find(([k]) => k.endsWith('Router'))?.[1]
      app.use('/api/v1', router as never)
    }

    await query(`INSERT INTO tenants (id, name, slug, status) VALUES ($1,'EPC A',$3,'active'), ($2,'EPC B',$4,'active')`, [A, B, `epc-a-${run}`, `epc-b-${run}`])
    for (const [name, u] of Object.entries(users)) {
      await query(`INSERT INTO users (id, tenant_id, email, display_name, password_hash, role, is_active) VALUES ($1,$2,$3,$4,'x',$5,true)`,
        [u.id, u.tenantId, `${name}-${run}@example.test`, name, u.role])
    }
    await query(`INSERT INTO projects (id, tenant_id, code, name) VALUES ($1,$2,'A-01','Project A'), ($3,$4,'B-01','Project B')`, [PROJECT_A, A, PROJECT_B, B])
    await query(`INSERT INTO project_members (tenant_id, project_id, user_id, source) VALUES ($1,$2,$3,'manual')`, [A, PROJECT_A, users.buyerA.id])
  }, 60_000)

  afterAll(async () => { if (IT_URL) await closePools() })

  it('runs as a role that row-level security applies to', async () => {
    expect(IT_URL_APP, 'the app role must be set, or isolation is not tested').toBeTruthy()
    expect(IT_URL_APP).not.toBe(IT_URL)
  })

  // ─── Bid to award ──────────────────────────────────────────────────────────

  describe('bid to award', () => {
    let estimate = '', proposal = '', project = ''

    it('prices an estimate and fixes it on approval', async () => {
      as(users.ownerA)
      estimate = (await ok(post('/estimates', { name: 'Compressor station', contingency_pct: 10 })))['data'].id
      await ok(post(`/estimates/${estimate}/lines`, { lines: [
        { csi_section: '03 30 00', description: 'Foundations', quantity: 120, unit: 'm3', unit_material: 400, unit_labor: 350, unit_equipment: 50 },
        { csi_section: '43 11 00', description: 'Compressor set', quantity: 2, unit: 'ea', unit_material: 400000, unit_labor: 20000, unit_equipment: 5000 },
      ] }))
      const { estimate: e } = (await ok(get(`/estimates/${estimate}`)))['data']
      expect(Number(e.subtotal_cost)).toBe(946_000)
      expect(Number(e.total_cost)).toBe(1_040_600)
      await ok(post(`/estimates/${estimate}/approve`))
      expect((await post(`/estimates/${estimate}/lines`, { lines: [{ description: 'Late', quantity: 1, unit: 'ea', unit_material: 1, unit_labor: 0, unit_equipment: 0 }] })).status).toBe(409)
    })

    it('will not submit a bid before its price passes the internal review', async () => {
      proposal = (await ok(post('/proposals', { title: 'Compressor station EPC', clientName: 'Permian Midstream', estimatedValue: 1_250_000 })))['proposal'].id
      expect((await post(`/proposals/${proposal}/submit`)).status).toBe(409)
      expect((await post(`/proposals/${proposal}/request-review`)).status, 'margin, contingency and risks are missing').toBe(409)
      await ok(send('patch', `/proposals/${proposal}/bid`, { estimate_id: estimate, margin_pct: 18, contingency_pct: 10, risk_summary: 'Compressor lead time; covered by early order.', bid_bond_required: true, bid_bond_amount: 60000 }))
      await ok(post(`/proposals/${proposal}/request-review`))
      await ok(post(`/proposals/${proposal}/review`, { decision: 'approved' }))
      const unbonded = await post(`/proposals/${proposal}/submit`)
      expect(unbonded.status).toBe(409)
      expect(unbonded.body.message).toMatch(/bid bond/)
      const review = async () => (await ok(get(`/proposals/${proposal}/bid`)))['data'].review_status
      const shown = { estimate_id: estimate, margin_pct: 18, contingency_pct: 10, risk_summary: 'Compressor lead time; covered by early order.' }
      await ok(send('patch', `/proposals/${proposal}/bid`, { ...shown, risk_summary: 'Compressor lead time; not covered.' }))
      expect(await review(), 'the reviewer approved the risks too').toBe('not_requested')
      await ok(send('patch', `/proposals/${proposal}/bid`, shown))
      await ok(post(`/proposals/${proposal}/request-review`))
      await ok(post(`/proposals/${proposal}/review`, { decision: 'approved' }))
      await ok(send('patch', `/proposals/${proposal}/bid`, { ...shown, bid_bond_reference: 'BB-7781' }))
      expect(await review(), 'the form sends every field; entering the bond changes no reviewed one').toBe('approved')
      await ok(post(`/proposals/${proposal}/submit`))
    })

    it('sends a changed price back through the review before award', async () => {
      const clar = (await ok(post(`/proposals/${proposal}/log`, { kind: 'clarification', reference: 'CL-01', subject: 'Confirm noise limit' })))['data']
      await ok(post(`/proposals/${proposal}/log/${clar.id}/answer`, { response: '85 dBA at 1 m' }))
      await ok(post(`/proposals/${proposal}/offers`, { amount: 1_200_000, margin_pct: 15 }))
      const award = { project_code: 'CS-100', award_reference: 'LOA-1', contract_type: 'epc' }
      const refused = await post(`/proposals/${proposal}/award`, award)
      expect(refused.status).toBe(409)
      expect(refused.body.message).toMatch(/internal review/)
      await ok(post(`/proposals/${proposal}/request-review`))
      await ok(post(`/proposals/${proposal}/review`, { decision: 'approved' }))
      const both = await Promise.all([post(`/proposals/${proposal}/award`, award), post(`/proposals/${proposal}/award`, { ...award, project_code: 'CS-101' })])
      expect(both.map(r => r.status).sort(), `two clicks make one project: ${both.map(r => r.body.message)}`).toEqual([201, 409])
      const bid = (await ok(get(`/proposals/${proposal}/bid`)))['data']
      project = bid.project_id
      expect(bid).toMatchObject({ status: 'won', award_reference: 'LOA-1' })
      expect(Number(bid.contract_value)).toBe(1_200_000)
      expect(bid.log[0]).toMatchObject({ status: 'closed', response: '85 dBA at 1 m' })
      expect(bid.offers.map((o: { round: number }) => o.round)).toHaveLength(2)
    })

    it('carries the whole estimate into the budget, contingency included', async () => {
      const { rows: [b] } = await query('SELECT id, original_total FROM budgets WHERE project_id=$1', [project])
      const { rows: items } = await query('SELECT cost_code, original_amount FROM budget_items WHERE budget_id=$1 ORDER BY sort_order', [b!['id']])
      expect(items.map(i => i['cost_code'])).toEqual(['03 30 00', '43 11 00', 'CONTINGENCY'])
      expect(items.reduce((s, i) => s + Number(i['original_amount']), 0)).toBe(Number(b!['original_total']))
      expect(Number(b!['original_total'])).toBe(1_040_600)
    })

    it('records the notice to proceed once', async () => {
      const res = await ok(post(`/proposals/${proposal}/notice-to-proceed`, { ntp_date: today }))
      expect(JSON.stringify(res)).toMatch(/bond|insurance|warnings/i)
      expect((await post(`/proposals/${proposal}/notice-to-proceed`, { ntp_date: today })).status).toBe(409)
    })
  })

  // ─── RFQ to delivery ───────────────────────────────────────────────────────

  describe('RFQ to delivery', () => {
    const vendors: string[] = []
    const bids: string[] = []
    let pkg = '', po = ''

    it('levels bids so the cheapest quote is not automatically the cheapest offer', async () => {
      as(users.ownerA)
      for (const name of ['Ariel Compression', 'Bluebonnet Rotating']) {
        vendors.push((await ok(post('/vendors', { code: name.slice(0, 4).toUpperCase(), name, type: 'supplier' })))['data'].id)
      }
      as(users.buyerA)
      pkg = (await ok(post(`/projects/${PROJECT_A}/bid-packages`, { title: 'Gas compressors', packageType: 'equipment', budgetAmount: 900000, requiredOnSite: shift(200), longLead: true })))['bidPackage'].id
      as(users.ownerA)
      await ok(post(`/bid-packages/${pkg}/issue`))
      as(users.buyerA)
      for (const [i, bidAmount] of [850000, 820000].entries()) {
        bids.push((await ok(post(`/bid-packages/${pkg}/submissions`, { vendorId: vendors[i], bidAmount, deliveryWeeks: 30 + i })))['data'].id)
      }
      const gap = { category: 'scope_gap', description: 'Lube oil skid not included', amount: 60000 }
      expect((await post(`/bid-submissions/${bids[1]}/leveling`, gap)).status, 'bidding is still open').toBe(409)
      as(users.ownerA)
      await ok(post(`/bid-packages/${pkg}/close`))
      as(users.buyerA)
      await ok(post(`/bid-submissions/${bids[1]}/leveling`, gap))
      const wrong = (await ok(post(`/bid-submissions/${bids[1]}/leveling`, { ...gap, amount: 1 })))['data'].id
      await ok(request(app).delete(`/api/v1/bid-submissions/${bids[1]}/leveling/${wrong}`))
      for (const id of bids) await ok(send('patch', `/bid-submissions/${id}/evaluation`, { compliant: true, technical_score: 80 }))
      const { bids: rows } = (await ok(get(`/bid-packages/${pkg}/evaluation`)))['data']
      const byId = Object.fromEntries(rows.map((r: { id: string }) => [r.id, r]))
      expect(byId[bids[0]!]).toMatchObject({ leveled_price: 850000, price_rank: 1 })
      expect(byId[bids[1]!]).toMatchObject({ leveled_price: 880000, price_rank: 2 })
    })

    it('keeps a buyer who is not on the project out', async () => {
      as(users.outsideA)
      expect((await get(`/bid-packages/${pkg}/evaluation`)).status).toBeGreaterThanOrEqual(403)
      expect((await post(`/bid-packages/${pkg}/submissions`, { vendorId: vendors[0], bidAmount: 1 })).status).toBeGreaterThanOrEqual(403)
      expect((await post('/purchase-orders', { project_id: PROJECT_A, vendor_id: vendors[0], po_number: 'X-1', title: 'X', subtotal: 1 })).status).toBeGreaterThanOrEqual(403)
    })

    it('awards once, and only by someone who may commit money', async () => {
      as(users.buyerA)
      expect((await post(`/bid-submissions/${bids[0]}/award`)).status).toBe(403)
      as(users.ownerA)
      const both = await Promise.all(bids.map(id => post(`/bid-submissions/${id}/award`)))
      expect(both.map(r => r.status).sort(), JSON.stringify(both.map(r => r.body.message))).toEqual([201, 409])
      const { rows } = await query('SELECT id, total_amount, status FROM purchase_orders WHERE project_id=$1', [PROJECT_A])
      expect(rows).toHaveLength(1)
      expect(rows[0]!['status']).toBe('pending_approval')
    })

    it('rescinds an award that was not committed, then awards again', async () => {
      const reason = { reason: 'Vendor withdrew its delivery date' }
      await ok(post(`/bid-packages/${pkg}/rescind-award`, reason))
      const { rows: bidRows } = await query('SELECT status FROM bid_submissions WHERE bid_package_id=$1', [pkg])
      expect(bidRows.map(r => r['status'])).not.toContain('accepted')
      const { rows: live } = await query(`SELECT id FROM purchase_orders WHERE project_id=$1 AND status <> 'cancelled'`, [PROJECT_A])
      expect(live).toHaveLength(0)
      const { bids: rows } = (await ok(get(`/bid-packages/${pkg}/evaluation`)))['data']
      const open = rows.find((b: { status: string }) => b.status === 'pending')
      expect(open, 'at least one bid can still be awarded').toBeTruthy()
      po = (await ok(post(`/bid-submissions/${open.id}/award`)))['data'].purchaseOrder.id
    })

    it('holds shipping until the factory test passes, then delivers the order', async () => {
      const step = (kind: string, body: object) => send('patch', `/purchase-orders/${po}/milestones/${kind}`, body)
      expect((await step('drawings_submitted', { actual_date: today })).status, 'not issued yet').toBe(409)
      await ok(post(`/purchase-orders/${po}/approve`))
      await ok(post(`/purchase-orders/${po}/issue`))
      expect((await post(`/bid-packages/${pkg}/rescind-award`, { reason: 'Too late' })).status, 'the order is committed').toBe(409)
      for (const k of ['drawings_submitted', 'drawings_approved', 'fabrication_start']) await ok(step(k, { actual_date: today }))
      await ok(step('fat', { actual_date: today, result: 'fail', notes: 'Vibration above limit' }))
      const blocked = await step('ready_to_ship', { actual_date: today })
      expect(blocked.status).toBe(409)
      expect(blocked.body.message).toMatch(/factory acceptance test failed/i)
      expect((await step('fat', { notes: 'fine now' })).status, 'findings are not rewritten').toBe(409)
      await ok(step('fat', { actual_date: today, result: 'pass' }))
      await ok(step('fat', { actual_date: today, result: 'pass', notes: 'Rebalanced' }))
      const fat = (await ok(get(`/purchase-orders/${po}/milestones`)))['data'].find((m: { kind: string }) => m.kind === 'fat')
      expect(fat, 'the failed test stays on record').toMatchObject({ result: 'pass', notes: 'Rebalanced', history: [{ result: 'fail', date: today, notes: 'Vibration above limit' }] })
      for (const k of ['ready_to_ship', 'shipped', 'delivered']) await ok(step(k, { actual_date: today }))
      const order = (await ok(get(`/purchase-orders/${po}`)))['data']
      expect(order.required_date, 'a plain day, whatever time zone the server runs in').toBe(shift(200))
      expect(order.status).toBe('delivered')
    })
  })

  // ─── Commitments ───────────────────────────────────────────────────────────

  it('counts a subcontract once however many invoices it has', async () => {
    as(users.ownerA)
    const vendor = (await ok(post('/vendors', { code: 'CIV', name: 'Caprock Civil', type: 'contractor' })))['data'].id
    const sc = (await ok(post(`/projects/${PROJECT_A}/subcontracts`, { vendorId: vendor, title: 'Civil works', contractValue: 500000 })))
    const id = (sc['subcontract'] ?? sc['data']).id
    const committed = async () => Number((await ok(get(`/projects/${PROJECT_A}/commitments`)))['data'].totalCommitted)
    const { getCostControlSnapshot } = await import('../services/costControl/costControlService')
    const before = [await committed(), JSON.stringify((({ committedSubs, committedPos }) => ({ committedSubs, committedPos }))(await getCostControlSnapshot(A, PROJECT_A)))]
    for (const n of [1, 2, 3]) {
      await query(`INSERT INTO subcontract_invoices (tenant_id, subcontract_id, inv_number, period_start, period_end, gross_amount, net_amount, status) VALUES ($1,$2,$3,CURRENT_DATE,CURRENT_DATE,1000,1000,'approved')`, [A, id, n])
    }
    expect([await committed(), JSON.stringify((({ committedSubs, committedPos }) => ({ committedSubs, committedPos }))(await getCostControlSnapshot(A, PROJECT_A)))]).toEqual(before)
  })

  // ─── Engineering ───────────────────────────────────────────────────────────

  it('will not issue a drawing for construction while a HAZOP recommendation is open', async () => {
    as(users.ownerA)
    const study = (await ok(post(`/projects/${PROJECT_A}/hazop-studies`, { title: 'Compressor suction' })))['data'].id
    const item = (await ok(post(`/hazop-studies/${study}/items`, {
      node: 'Suction scrubber', parameter: 'level', deviation: 'more', cause: 'Dump valve stuck', consequence: 'Liquid carryover', severity: 4, likelihood: 3, recommendation: 'Add high-high level trip',
    })))['data'].id
    const drawing = (await ok(post(`/projects/${PROJECT_A}/drawings`, { sheet_number: 'P-101', title: 'Suction P&ID', discipline: 'process', current_rev: 'A' })))['drawing'].id
    const issue = (issue_status: string) => post(`/drawings/${drawing}/issue`, { issue_status })
    expect((await issue('as_built')).status).toBe(409)
    const refused = await issue('issued_for_construction')
    expect(refused.status).toBe(409)
    expect(refused.body.message).toMatch(/1 HAZOP recommendation is still open/)
    await ok(post(`/hazop-items/${item}/close`, { resolution: 'LAHH-101 added on rev B' }))
    await ok(issue('issued_for_construction'))
    await ok(post(`/drawings/${drawing}/revisions`, { rev: 'B', issued_date: today }))
    expect((await ok(get(`/drawings/${drawing}/revisions`)))['revisions'][0].issued_date, 'a day, with no time zone to shift it').toBe(today)
    const { rows } = await query('SELECT current_rev, issue_status FROM drawings WHERE id=$1', [drawing])
    expect(rows[0], 'a new revision starts unreleased').toEqual({ current_rev: 'B', issue_status: 'preliminary' })
  })

  // ─── Safety ────────────────────────────────────────────────────────────────

  it('issues a permit only against an approved JHA', async () => {
    as(users.ownerA)
    const jha = (await ok(post(`/projects/${PROJECT_A}/safety/jhas`, { task: 'Weld suction header' })))['data'].id
    const permit = (await ok(post(`/projects/${PROJECT_A}/safety/permits`, {
      jha_id: jha, permit_type: 'hot_work', description: 'Header welds', location: 'Compressor pad', holder: 'D. Ortiz',
      valid_from: new Date().toISOString(), valid_to: new Date(Date.now() + 8 * 3_600_000).toISOString(),
    })))['data'].id
    expect((await post(`/safety/permits/${permit}/issue`)).status).toBe(409)
    expect((await post(`/safety/jhas/${jha}/approve`)).status, 'no steps yet').toBe(409)
    await ok(post(`/safety/jhas/${jha}/steps`, { step: 'Weld', hazard: 'Fire', control: 'Fire watch and extinguisher' }))
    await ok(post(`/safety/jhas/${jha}/approve`))
    await ok(post(`/safety/permits/${permit}/issue`))
    await ok(post(`/safety/permits/${permit}/close`))
    expect((await post(`/safety/permits/${permit}/close`)).status).toBe(409)
    await ok(post(`/projects/${PROJECT_A}/safety/toolbox-talks`, { topic: 'Hot work', held_on: today, presenter: 'D. Ortiz', attendee_count: 9 }))
  })

  // ─── Closeout and contract administration ──────────────────────────────────

  it('judges guarantees, warranties, claims and delay damages from what was recorded', async () => {
    as(users.ownerA)
    const g = (await ok(post(`/projects/${PROJECT_A}/performance-guarantees`, { parameter: 'Throughput', unit: 'MMSCFD', guaranteed_value: 100, direction: 'min', tolerance_pct: 2 })))['data'].id
    await ok(send('patch', `/performance-guarantees/${g}`, { measured_value: 97, test_date: today }))
    expect((await ok(get(`/projects/${PROJECT_A}/performance-guarantees`)))['data'][0]).toMatchObject({ status: 'fail' })

    await ok(post(`/projects/${PROJECT_A}/closeout-items`, { kind: 'spare_part', description: 'Valve kits', qty_required: 4 }))
    await ok(post(`/projects/${PROJECT_A}/warranties`, { item: 'Compressors', provider: 'Ariel Compression', start_date: today, duration_months: 24 }))
    await ok(post(`/projects/${PROJECT_A}/securities`, { kind: 'performance_bond', provider: 'Lone Star Surety', reference: 'PB-1', amount: 120000, effective_date: today, expiry_date: shift(400) }))

    const claim = (await ok(post(`/projects/${PROJECT_A}/claims`, { direction: 'to_owner', category: 'delay', title: 'Late site access', event_date: shift(-20), amount_claimed: 80000, days_claimed: 15 })))['data'].id
    expect((await post(`/claims/${claim}/settle`, { settled_amount: 1, settled_days: 1, decision_notes: 'x' })).status, 'not submitted').toBe(409)
    await ok(post(`/claims/${claim}/submit`, { notice_date: shift(-10) }))

    await ok(send('put', `/projects/${PROJECT_A}/delay-damages`, { completion_date: shift(-30), rate_per_day: 5000, cap_amount: 1_000_000 }))
    const before = (await ok(get(`/projects/${PROJECT_A}/delay-damages`)))['data']
    await ok(post(`/claims/${claim}/settle`, { settled_amount: 60000, settled_days: 10, decision_notes: 'Agreed on 10 days' }))
    const after = (await ok(get(`/projects/${PROJECT_A}/delay-damages`)))['data']
    expect(before.result.exposure - after.result.exposure, 'ten granted days at 5,000 a day').toBe(50_000)

    // The same days written up as an approved change order count once.
    const { rows: [co] } = await query(
      `INSERT INTO change_orders (tenant_id, project_id, co_number, title, status, schedule_impact_days) VALUES ($1,$2,'CO-7','Added tie-in','approved',7) RETURNING id`, [A, PROJECT_A])
    const second = (await ok(post(`/projects/${PROJECT_A}/claims`, { direction: 'to_owner', category: 'scope', title: 'Added tie-in', event_date: shift(-9), days_claimed: 7 })))['data'].id
    await ok(post(`/claims/${second}/submit`, { notice_date: shift(-8) }))
    await ok(post(`/claims/${second}/settle`, { settled_amount: 0, settled_days: 7, decision_notes: 'As change order', change_order_id: co!['id'] }))
    expect((await ok(get(`/projects/${PROJECT_A}/delay-damages`)))['data'].extension).toEqual({ changeOrderDays: 7, claimDays: 10 })
  })

  // ─── The remaining write paths, once each ───────────────────────────────────

  it('runs every other action against the real schema', async () => {
    as(users.ownerA)
    // Vendors and prequalification
    const v = (await ok(post('/vendors', { code: 'PMP', name: 'Mesquite Pumps', type: 'supplier' })))['data'].id
    const q = (await ok(post(`/vendors/${v}/prequalifications`, { annual_revenue: 9_000_000, emr: 0.82, trir: 1.1, years_experience: 14 })))['data'].id
    await ok(post(`/vendors/prequalifications/${q}/decide`, { decision: 'conditional', expires_on: shift(365), decision_notes: 'Up to $500k' }))
    await ok(post(`/vendors/${v}/approve`))

    // A second round, a withdrawal and a subcontract award
    const pkg = (await ok(post(`/projects/${PROJECT_A}/bid-packages`, { title: 'Insulation', packageType: 'subcontract' })))['bidPackage'].id
    await ok(post(`/bid-packages/${pkg}/issue`))
    const mine = (await ok(post(`/bid-packages/${pkg}/submissions`, { vendorId: v, bidAmount: 90000 })))['data'].id
    const { rows: [other] } = await query('SELECT id FROM vendors WHERE tenant_id=$1 AND id<>$2 LIMIT 1', [A, v])
    const theirs = (await ok(post(`/bid-packages/${pkg}/submissions`, { vendorId: other!['id'], bidAmount: 95000 })))['data'].id
    await ok(post(`/bid-packages/${pkg}/close`))
    await ok(post(`/bid-submissions/${theirs}/withdraw`, { reason: 'No crew' }))
    await ok(post(`/bid-submissions/${mine}/offers`, { amount: 88000, notes: 'Best and final' }))
    // Notes written before anyone decides on compliance are kept.
    await ok(send('patch', `/bid-submissions/${mine}/evaluation`, { compliance_notes: 'Waiting for the seal data sheet' }))
    expect((await ok(get(`/bid-packages/${pkg}/evaluation`)))['data'].bids.find((b: { id: string }) => b.id === mine)).toMatchObject({ compliant: null, compliance_notes: 'Waiting for the seal data sheet' })
    await ok(send('patch', `/bid-submissions/${mine}/evaluation`, { compliant: true, ranking: 'preferred' }))
    const awarded = (await ok(post(`/bid-submissions/${mine}/award`, { retentionPct: 5 })))['data']
    expect(Number(awarded.subcontract.contract_value), 'the final offer, not the first bid').toBe(88000)
    const rescind = { reason: 'Scope moved to the general contractor' }
    expect((await post(`/bid-packages/${pkg}/rescind-award`, rescind)).status, 'the subcontract is still active').toBe(409)
    await ok(send('patch', `/subcontracts/${awarded.subcontract.id}/status`, { status: 'terminated' }))
    await ok(post(`/bid-packages/${pkg}/rescind-award`, rescind))

    // A purchase order raised by hand
    const po = (await ok(post('/purchase-orders', { project_id: PROJECT_A, vendor_id: v, po_number: `PO-${run}`, title: 'Transfer pumps', subtotal: 40000, tax_amount: 3300, required_date: shift(90) })))['data']
    expect(Number(po.total_amount)).toBe(43300)
    expect((await post('/purchase-orders', { project_id: PROJECT_A, vendor_id: v, po_number: `PO-${run}`, title: 'Duplicate', subtotal: 1 })).status).toBe(409)
    await ok(post(`/purchase-orders/${po.id}/milestones`))
    await ok(send('patch', `/purchase-orders/${po.id}/milestones/fat`, { planned_date: shift(60), forecast_date: shift(65) }))
    await ok(send('patch', `/purchase-orders/${po.id}`, { title: 'Transfer pumps and spares', status: 'pending_approval' }))
    await ok(post(`/purchase-orders/${po.id}/approve`))
    expect((await send('patch', `/purchase-orders/${po.id}`, { subtotal: 99999 })).status, 'the approved price is fixed').toBe(409)
    await ok(post(`/purchase-orders/${po.id}/issue`))
    for (const k of ['drawings_submitted', 'drawings_approved', 'fabrication_start']) await ok(send('patch', `/purchase-orders/${po.id}/milestones/${k}`, { actual_date: today }))
    await ok(post(`/purchase-orders/${po.id}/waive-factory-test`, { reason: 'Catalogue item' }))
    await ok(post(`/purchase-orders/${po.id}/cancel`, { reason: 'Pumps found in surplus' }))

    // Bids: a returned review and a manual stage
    const p = (await ok(post('/proposals', { title: 'Tank farm', clientName: 'Gulf Terminals', estimatedValue: 400000 })))['proposal'].id
    await ok(post(`/proposals/${p}/stage`, { stage: 'rfp_received' }))
    await ok(send('patch', `/proposals/${p}/bid`, { margin_pct: 12, contingency_pct: 8, risk_summary: 'Soil data is thin.' }))
    await ok(post(`/proposals/${p}/request-review`))
    await ok(post(`/proposals/${p}/review`, { decision: 'rejected', notes: 'Price the piling' }))
    expect((await ok(get(`/proposals/${p}/bid`)))['data']).toMatchObject({ review_status: 'rejected', bid_stage: 'estimating' })
    await ok(post(`/proposals/${p}/no-bid`))

    // HAZOP reassignment, closeout delivery, security release, claim outcomes, permit rejection
    const study = (await ok(post(`/projects/${PROJECT_A}/hazop-studies`, { title: 'Discharge' })))['data'].id
    const item = (await ok(post(`/hazop-studies/${study}/items`, { node: 'Cooler', parameter: 'temperature', deviation: 'more', cause: 'Fan trip', consequence: 'High discharge temperature', severity: 3, likelihood: 3, recommendation: 'Add trip' })))['data'].id
    await ok(send('patch', `/hazop-items/${item}`, { action_owner: 'L. Chen', due_date: shift(14) }))
    expect((await ok(get(`/hazop-studies/${study}/items`)))['data']).toHaveLength(1)

    const { rows: [spare] } = await query('SELECT id FROM closeout_items WHERE project_id=$1', [PROJECT_A])
    await ok(send('patch', `/closeout-items/${spare!['id']}`, { qty_delivered: 4, delivered_on: today, received_by: 'R. Vega' }))
    const { rows: [bond] } = await query('SELECT id FROM project_securities WHERE project_id=$1', [PROJECT_A])
    await ok(post(`/securities/${bond!['id']}/release`))
    for (const [outcome, first] of [['reject', true], ['withdraw', false]] as const) {
      const c = (await ok(post(`/projects/${PROJECT_A}/claims`, { direction: 'from_subcontractor', category: 'scope', title: `Extra ${outcome}`, event_date: shift(-5) })))['data'].id
      if (first) await ok(post(`/claims/${c}/submit`, { notice_date: today }))
      await ok(post(`/claims/${c}/${outcome}`, { decision_notes: 'Not supported by the contract' }))
    }
    const { rows: [jha] } = await query('SELECT id FROM jhas WHERE project_id=$1', [PROJECT_A])
    const permit = (await ok(post(`/projects/${PROJECT_A}/safety/permits`, { jha_id: jha!['id'], permit_type: 'lifting', description: 'Set cooler', location: 'Pad', holder: 'M. Diaz', valid_from: new Date().toISOString(), valid_to: new Date(Date.now() + 3_600_000).toISOString() })))['data'].id
    await ok(post(`/safety/permits/${permit}/reject`))
    for (const list of ['claims', 'securities', 'warranties', 'closeout-items', 'performance-guarantees', 'safety/jhas', 'safety/permits', 'safety/toolbox-talks', 'hazop-studies']) {
      expect((await ok(get(`/projects/${PROJECT_A}/${list}`)))['data'].length, list).toBeGreaterThan(0)
    }
  })

  // ─── Records from before these rules, and ways around them ──────────────────

  it('lets a bid submitted before the review existed be reviewed and awarded', async () => {
    as(users.ownerA)
    const p = (await ok(post('/proposals', { title: 'Older bid', clientName: 'Gulf Terminals', estimatedValue: 100000 })))['proposal'].id
    await query(`UPDATE proposals SET status='submitted', bid_stage='submitted', submitted_date=CURRENT_DATE WHERE id=$1`, [p])
    expect((await post(`/proposals/${p}/award`, { project_code: `OLD-${run}`, award_reference: 'LOA-1' })).status, 'not reviewed yet').toBe(409)
    await ok(send('patch', `/proposals/${p}/bid`, { margin_pct: 10, contingency_pct: 5, risk_summary: 'Fixed price steel.' }))
    expect((await send('patch', `/proposals/${p}/bid`, { margin_pct: 25 })).status, 'a recorded margin is part of the submitted price').toBe(409)
    await ok(post(`/proposals/${p}/request-review`))
    await ok(post(`/proposals/${p}/review`, { decision: 'approved' }))
    const award = (await ok(post(`/proposals/${p}/award`, { project_code: `OLD-${run}`, award_reference: 'LOA-1', contract_value: 95000 })))['data']
    expect(award.warnings.join(' '), 'signed below the reviewed price').toMatch(/reviewed price of 100,000/)
  })

  it('lets the second bid on a shared estimate move to another one', async () => {
    as(users.ownerA)
    const estimates: string[] = [], bids: string[] = []
    for (const name of ['Shared', 'Own']) {
      const e = (await ok(post('/estimates', { name, contingency_pct: 10 })))['data'].id
      await ok(post(`/estimates/${e}/lines`, { lines: [{ description: 'Skid', quantity: 1, unit: 'ea', unit_material: 1000, unit_labor: 0, unit_equipment: 0 }] }))
      await ok(post(`/estimates/${e}/approve`))
      estimates.push(e)
    }
    const review = async (p: string) => { await ok(post(`/proposals/${p}/request-review`)); await ok(post(`/proposals/${p}/review`, { decision: 'approved' })) }
    for (const title of ['First', 'Second']) {
      const p = (await ok(post('/proposals', { title, clientName: 'Permian Midstream', estimatedValue: 2000 })))['proposal'].id
      await ok(send('patch', `/proposals/${p}/bid`, { estimate_id: estimates[0], margin_pct: 10, contingency_pct: 5, risk_summary: 'None known.' }))
      await review(p)
      await ok(post(`/proposals/${p}/submit`))
      bids.push(p)
    }
    await ok(post(`/proposals/${bids[0]}/award`, { project_code: `SH1-${run}`, award_reference: 'LOA' }))
    expect((await post(`/proposals/${bids[1]}/award`, { project_code: `SH2-${run}`, award_reference: 'LOA' })).status).toBe(409)
    await ok(send('patch', `/proposals/${bids[1]}/bid`, { estimate_id: estimates[1] }))
    await review(bids[1]!)
    await ok(post(`/proposals/${bids[1]}/award`, { project_code: `SH2-${run}`, award_reference: 'LOA' }))
  })

  it('keeps a terminated subcontract terminated, so a package is committed once', async () => {
    as(users.ownerA)
    const vendors: string[] = [], bids: string[] = []
    for (const code of ['PA', 'PB']) vendors.push((await ok(post('/vendors', { code: `${code}${run}`, name: `Painter ${code}`, type: 'contractor' })))['data'].id)
    const pkg = (await ok(post(`/projects/${PROJECT_A}/bid-packages`, { title: 'Painting' })))['bidPackage'].id
    await ok(post(`/bid-packages/${pkg}/issue`))
    await ok(send('patch', `/bid-packages/${pkg}`, { bidDueDate: shift(20) }))
    for (const v of vendors) bids.push((await ok(post(`/bid-packages/${pkg}/submissions`, { vendorId: v, bidAmount: 100000 })))['data'].id)
    await ok(post(`/bid-packages/${pkg}/close`))
    expect((await send('patch', `/bid-packages/${pkg}`, { title: 'Other work' })).status, 'the bids answer this scope').toBe(409)
    for (const b of bids) await ok(send('patch', `/bid-submissions/${b}/evaluation`, { compliant: true }))
    const first = (await ok(post(`/bid-submissions/${bids[0]}/award`)))['data'].subcontract.id
    await ok(send('patch', `/subcontracts/${first}/status`, { status: 'terminated' }))
    await ok(post(`/bid-packages/${pkg}/rescind-award`, { reason: 'Did not mobilize' }))
    await ok(post(`/bid-submissions/${bids[1]}/award`))
    expect((await send('patch', `/subcontracts/${first}/status`, { status: 'active' })).status).toBe(409)
  })

  it('holds an edited order to the same limits as a new one', async () => {
    as(users.ownerA)
    const v = (await ok(post('/vendors', { code: `BLT${run}`, name: 'Bolt supplier', type: 'supplier' })))['data'].id
    const order = (n: string, more: object = {}) => post('/purchase-orders', { project_id: PROJECT_A, vendor_id: v, po_number: `${n}-${run}`, title: 'Bolts', subtotal: 1000, ...more })
    const id = (await ok(order('LIM')))['data'].id
    for (const bad of [{ total_amount: -5_000_000 }, { total_amount: 'NaN' }, { required_date: 'soon' }, { required_date: '2026-02-31' }, { currency: 'JPY' }]) {
      expect((await send('patch', `/purchase-orders/${id}`, bad)).status, JSON.stringify(bad)).toBe(422)
    }
    expect((await order('JPY', { currency: 'JPY' })).status, 'there are no exchange rates to add it up with').toBe(422)
    const edited = (await ok(send('patch', `/purchase-orders/${id}`, { tax_amount: 80, required_date: '' })))['data']
    expect(Number(edited.total_amount), 'the total follows its parts').toBe(1080)

    await ok(send('patch', `/purchase-orders/${id}`, { status: 'pending_approval' }))
    await ok(post(`/purchase-orders/${id}/approve`))
    await ok(post(`/purchase-orders/${id}/issue`))
    await ok(post(`/purchase-orders/${id}/milestones`))
    expect((await send('patch', `/purchase-orders/${id}`, { status: 'partial_delivery' })).status, 'nothing has been tested or shipped').toBe(409)
  })

  it('records a part delivery and takes back one entered by mistake', async () => {
    as(users.ownerA)
    const { rows: [v] } = await query(`SELECT id FROM vendors WHERE tenant_id=$1 AND status NOT IN ('suspended','blacklisted') LIMIT 1`, [A])
    const id = (await ok(post('/purchase-orders', { project_id: PROJECT_A, vendor_id: v!['id'], po_number: `PRT-${run}`, title: 'Gaskets', subtotal: 500, status: 'pending_approval' })))['data'].id
    await ok(post(`/purchase-orders/${id}/approve`))
    await ok(post(`/purchase-orders/${id}/issue`))
    await ok(send('patch', `/purchase-orders/${id}`, { status: 'partial_delivery' }))
    expect((await post(`/purchase-orders/${id}/cancel`, { reason: 'x' })).status, 'goods have arrived').toBe(409)
    expect((await post(`/purchase-orders/${id}/issue`)).status, 'a stale Issue click must not take the delivery back').toBe(409)
    expect((await ok(post(`/purchase-orders/${id}/issue`, { undo: true })))['data'].status).toBe('issued')
    expect((await post(`/purchase-orders/${id}/issue`, { undo: true })).status, 'nothing left to undo').toBe(409)
    await ok(send('patch', `/purchase-orders/${id}/milestones/delivered`, { actual_date: today }))
  })

  it('leaves an order total alone when only its address changes', async () => {
    as(users.ownerA)
    const { rows: [v] } = await query('SELECT id FROM vendors WHERE tenant_id=$1 LIMIT 1', [A])
    const id = (await ok(post('/purchase-orders', { project_id: PROJECT_A, vendor_id: v!['id'], po_number: `ADR-${run}`, title: 'Valves', subtotal: 0 })))['data'].id
    // Orders from before the screen existed can hold a total with no breakdown.
    await query('UPDATE purchase_orders SET subtotal=0, tax_amount=0, total_amount=50000 WHERE id=$1', [id])
    const total = async (body: object) => Number((await ok(send('patch', `/purchase-orders/${id}`, body)))['data'].total_amount)
    expect(await total({ subtotal: 0, tax_amount: 0, shipping_to: 'Gate 2' })).toBe(50000)
    expect(await total({ subtotal: 40000, tax_amount: 3000 })).toBe(43000)
  })

  it('flags a bid as late when the vendor revised it, not when a typing error was fixed', async () => {
    as(users.ownerA)
    const { rows: [v] } = await query('SELECT id FROM vendors WHERE tenant_id=$1 LIMIT 1', [A])
    const pkg = (await ok(post(`/projects/${PROJECT_A}/bid-packages`, { title: 'Paint', packageType: 'subcontract', bidDueDate: shift(-2) })))['bidPackage'].id
    await ok(post(`/bid-packages/${pkg}/issue`))
    const enter = (body: object) => post(`/bid-packages/${pkg}/submissions`, { vendorId: v!['id'], ...body })
    const bid = (await ok(enter({ bidAmount: 5000 })))['data'].id
    await query(`UPDATE bid_submissions SET submitted_at = now() - interval '3 days' WHERE id=$1`, [bid])
    const late = async () => (await ok(get(`/bid-packages/${pkg}/evaluation`)))['data'].bids[0].late
    await ok(enter({ bidAmount: 50000, revised: false }))
    expect(await late()).toBe(false)
    await ok(enter({ bidAmount: 48000, revised: true }))
    expect(await late()).toBe(true)
  })

  it('never deletes a drawing somebody may have built from', async () => {
    as(users.ownerA)
    // A project of its own: another test leaves a HAZOP recommendation open on Project A.
    const project = randomUUID()
    await query(`INSERT INTO projects (id, tenant_id, code, name) VALUES ($1,$2,$3,'Drawings')`, [project, A, `DWG-${run}`])
    const id = (await ok(post(`/projects/${project}/drawings`, { sheet_number: 'P-201', title: 'P&ID', discipline: 'process', current_rev: 'A' })))['drawing'].id
    await ok(post(`/drawings/${id}/issue`, { issue_status: 'issued_for_construction' }))
    const status = async () => (await ok(get(`/drawings/${id}`)))['drawing'].issue_status
    await ok(send('patch', `/drawings/${id}`, { current_rev: 'A', title: 'P&ID, inlet' }))
    expect(await status(), 'the same revision is still released').toBe('issued_for_construction')
    await ok(send('patch', `/drawings/${id}`, { current_rev: 'B' }))
    expect(await status(), 'a new revision is not').toBe('preliminary')
    expect((await request(app).delete(`/api/v1/drawings/${id}`)).status).toBe(409)
    expect((await ok(get(`/drawings/${id}`)))['drawing'].releases).toMatchObject([{ rev: 'A', status: 'issued_for_construction', by: users.ownerA.id }])
    expect((await ok(get(`/projects/${project}/drawings`)))['drawings'][0].releases, 'the screen opens from the list').toHaveLength(1)
  })

  it('takes back an entry made by mistake, but not one already acted on', async () => {
    as(users.ownerA)
    const remove = (path: string) => request(app).delete(`/api/v1${path}`)
    const add = async (list: string, body: object) => (await ok(post(`/projects/${PROJECT_A}/${list}`, body)))['data'].id as string
    const g = () => add('performance-guarantees', { parameter: 'Noise', unit: 'dBA', guaranteed_value: 85, direction: 'max' })
    await ok(remove(`/performance-guarantees/${await g()}`))
    const tested = await g()
    await ok(send('patch', `/performance-guarantees/${tested}`, { measured_value: 91, test_date: today }))
    expect((await remove(`/performance-guarantees/${tested}`)).status, 'a failed test cannot be made to disappear').toBe(409)

    const c = () => add('closeout-items', { kind: 'manual', description: 'Compressor manual' })
    await ok(remove(`/closeout-items/${await c()}`))
    const delivered = await c()
    await ok(send('patch', `/closeout-items/${delivered}`, { qty_delivered: 1, delivered_on: today, received_by: 'R. Vega' }))
    expect((await remove(`/closeout-items/${delivered}`)).status).toBe(409)
    await ok(remove(`/warranties/${await add('warranties', { item: 'Pumps', provider: 'Mesquite Pumps', start_date: today, duration_months: 12 })}`))
    await ok(remove(`/safety/toolbox-talks/${await add('safety/toolbox-talks', { topic: 'Heat stress', held_on: today, presenter: 'M. Diaz', attendee_count: 9 })}`))

    // What was removed, and by whom, stays in the audit log.
    const removed = async (resource: string) => (await query(`SELECT user_id, old_data FROM audit_log WHERE tenant_id=$1 AND action='delete' AND resource=$2 AND old_data IS NOT NULL ORDER BY created_at DESC LIMIT 1`, [A, resource])).rows[0]
    expect(await removed('warranties')).toMatchObject({ user_id: users.ownerA.id, old_data: { item: 'Pumps', duration_months: 12 } })
    expect(await removed('toolbox_talks')).toMatchObject({ old_data: { topic: 'Heat stress', attendee_count: 9 } })

    const partial = await add('closeout-items', { kind: 'spare_part', description: 'Valve kits', qty_required: 6 })
    await ok(send('patch', `/closeout-items/${partial}`, { qty_delivered: 4, delivered_on: today, received_by: 'R. Vega' }))
    expect((await ok(get(`/projects/${PROJECT_A}/closeout-items`)))['data'].find((i: { id: string }) => i.id === partial)).toMatchObject({ status: 'partial', delivered_on: today, received_by: 'R. Vega' })

    const jha = await add('safety/jhas', { task: 'Lift cooler' })
    for (const step of ['Rig', 'Lift', 'Set']) await ok(post(`/safety/jhas/${jha}/steps`, { step, hazard: 'Dropped load', control: 'Exclusion zone' }))
    const steps = async () => (await ok(get(`/projects/${PROJECT_A}/safety/jhas`)))['data'].find((j: { id: string }) => j.id === jha).steps as { id: string; step: string }[]
    await ok(remove(`/safety/jhas/${jha}/steps/${(await steps())[1]!.id}`))
    expect((await steps()).map(s => s.step)).toEqual(['Rig', 'Set'])
    expect(await removed('jha_steps')).toMatchObject({ old_data: { step: 'Lift', hazard: 'Dropped load' } })
    await ok(post(`/safety/jhas/${jha}/approve`))
    expect((await remove(`/safety/jhas/${jha}/steps/${(await steps())[0]!.id}`)).status, 'people signed it').toBe(409)

    const e = (await ok(post('/estimates', { name: 'Typo', contingency_pct: 1 })))['data'].id
    await ok(post(`/estimates/${e}/lines`, { lines: [{ description: 'Skid', quantity: 1, unit: 'ea', unit_material: 1000, unit_labor: 0, unit_equipment: 0 }] }))
    const fixed = (await ok(send('patch', `/estimates/${e}`, { name: 'Pump station', contingency_pct: 10 })))['data'].estimate
    expect([fixed.name, Number(fixed.total_cost)]).toEqual(['Pump station', 1100])
    await ok(post(`/estimates/${e}/approve`))
    expect((await send('patch', `/estimates/${e}`, { name: 'Pump station', contingency_pct: 50 })).status).toBe(409)
  })

  // ─── Tenant isolation ──────────────────────────────────────────────────────

  it('gives a colleague who is not on the project none of its records', async () => {
    const records: Record<string, string> = {}
    for (const [table, path] of Object.entries({
      claims: 'claims/:id/submit', hazop_items: 'hazop-items/:id/close', jhas: 'safety/jhas/:id/steps', work_permits: 'safety/permits/:id/close',
      performance_guarantees: 'performance-guarantees/:id', closeout_items: 'closeout-items/:id', project_securities: 'securities/:id/release',
      warranties: 'warranties/:id', toolbox_talks: 'safety/toolbox-talks/:id', bid_packages: 'bid-packages/:id',
    })) records[path] = (await query(`SELECT id FROM ${table} WHERE tenant_id=$1 LIMIT 1`, [A])).rows[0]!['id'] as string
    as(users.outsideA)
    for (const [path, id] of Object.entries(records)) {
      const url = `/${path.replace(':id', id)}`
      const res = path.endsWith(':id') ? await request(app).delete(`/api/v1${url}`) : await post(url, { notice_date: today })
      expect([403, 404], `${path} → ${res.status}`).toContain(res.status)
    }
    for (const list of ['claims', 'securities', 'warranties', 'closeout-items', 'performance-guarantees', 'delay-damages', 'safety/jhas', 'safety/permits', 'hazop-studies', 'bid-packages']) {
      expect([403, 404], list).toContain((await get(`/projects/${PROJECT_A}/${list}`)).status)
    }
  })

  it('gives another tenant nothing, by project, by record or by borrowed id', async () => {
    as(users.ownerB)
    for (const path of ['bid-packages', 'hazop-studies', 'claims', 'securities', 'warranties', 'closeout-items', 'performance-guarantees', 'delay-damages', 'safety/jhas', 'safety/permits', 'safety/toolbox-talks', 'drawings', 'commitments']) {
      const res = await get(`/projects/${PROJECT_A}/${path}`)
      expect([403, 404], `${path} → ${res.status}`).toContain(res.status)
    }
    const own = async (table: string) => (await query(`SELECT id FROM ${table} WHERE tenant_id=$1 LIMIT 1`, [A])).rows[0]!['id'] as string
    for (const [table, method, path] of [
      ['bid_submissions', 'post', (id: string) => `/bid-submissions/${id}/withdraw`],
      ['purchase_orders', 'post', (id: string) => `/purchase-orders/${id}/cancel`],
      ['proposals',       'post', (id: string) => `/proposals/${id}/award`],
      ['estimates',       'post', (id: string) => `/estimates/${id}/approve`],
      ['hazop_items',     'post', (id: string) => `/hazop-items/${id}/close`],
      ['drawings',        'post', (id: string) => `/drawings/${id}/issue`],
      ['work_permits',    'post', (id: string) => `/safety/permits/${id}/close`],
      ['jhas',            'post', (id: string) => `/safety/jhas/${id}/approve`],
      ['claims',          'post', (id: string) => `/claims/${id}/withdraw`],
      ['vendors',         'post', (id: string) => `/vendors/${id}/prequalifications`],
    ] as const) {
      const res = await send(method, path(await own(table)), { reason: 'x', resolution: 'x', decision_notes: 'x', issue_status: 'issued_for_review', project_code: 'Z', award_reference: 'Z', years_experience: 5 })
      expect([403, 404], `${table} → ${res.status} ${JSON.stringify(res.body)}`).toContain(res.status)
    }
    // Foreign keys are not checked under row-level security, so a borrowed id must be refused by the service.
    const vendorOfA = await own('vendors')
    const res = await post('/purchase-orders', { project_id: PROJECT_B, vendor_id: vendorOfA, po_number: 'B-1', title: 'Borrowed vendor', subtotal: 10 })
    expect(res.status, JSON.stringify(res.body)).toBe(404)
    const p = (await ok(post('/proposals', { title: 'B bid', clientName: 'Client B' })))['proposal'].id
    expect((await send('patch', `/proposals/${p}/bid`, { estimate_id: await own('estimates') })).status).toBe(404)
    const { rows: [co] } = await query(`INSERT INTO change_orders (tenant_id, project_id, co_number, title) VALUES ($1,$2,'CO-1','Theirs') RETURNING id`, [A, PROJECT_A])
    expect((await post(`/projects/${PROJECT_B}/bid-packages`, { title: 'Borrowed change order', changeOrderId: co!['id'] })).status).toBe(404)
    expect((await post(`/projects/${PROJECT_B}/bid-packages`, { title: 'Bad date', requiredOnSite: 'soon' })).status).toBe(422)
  })
})
