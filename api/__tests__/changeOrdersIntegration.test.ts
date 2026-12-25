/**
 * Change orders against a REAL PostgreSQL and the REAL router.
 *
 * `change_orders.co_number` is VARCHAR (migration 007) while the service treats
 * it as a number, so every create failed with "COALESCE types text and integer
 * cannot be matched". Mocked suites cannot see that: only the database can.
 *
 * Skipped unless `ACCOUNTING_IT_DATABASE_URL` points at a migrated database.
 * See accountingBoundaryIntegration.test.ts for the pattern and the CI job.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import express, { type Express } from 'express'
import request from 'supertest'

const IT_URL     = process.env['ACCOUNTING_IT_DATABASE_URL']
const IT_URL_APP = process.env['ACCOUNTING_IT_DATABASE_URL_APP']

const TENANT  = 'c0000000-0000-4000-8000-00000000c001'
const OWNER   = 'c1000000-0000-4000-8000-00000000c001'
const NEW_PRJ = 'c2000000-0000-4000-8000-00000000c001'
const OLD_PRJ = 'c3000000-0000-4000-8000-00000000c001'
const BUSY_PRJ = 'c4000000-0000-4000-8000-00000000c001'
const ALERT_PRJ = 'c6000000-0000-4000-8000-00000000c001'
const TASK    = 'c5000000-0000-4000-8000-00000000c001'

// Identity is the one stubbed layer.
vi.mock('../auth', () => ({
  requireAuth: (req: Record<string, unknown>, _res: unknown, next: () => void) => {
    req['auth'] = { sub: 'c1000000-0000-4000-8000-00000000c001', tid: 'c0000000-0000-4000-8000-00000000c001', role: 'owner', jti: 'it' }
    next()
  },
  requireRole: () => (_r: unknown, _s: unknown, n: () => void) => n(),
}))

const describeIt = IT_URL ? describe : describe.skip

describeIt('change orders, against a real database', () => {
  let app: Express
  let query: (t: string, v?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>
  let closePools: () => Promise<void>

  beforeAll(async () => {
    // Must precede the first import of `../db/pool`, which reads these at load.
    process.env['DATABASE_URL']     = IT_URL
    process.env['DATABASE_URL_APP'] = IT_URL_APP ?? IT_URL

    const pool = await import('../db/pool')
    query = pool.query as never
    closePools = async () => { try { await pool.pool.end() } catch { /* already closed */ } }

    const { changeOrdersRouter } = await import('../routes/changeOrders')
    const { costControlRouter } = await import('../routes/costControl')
    const { notificationsRouter } = await import('../routes/notifications')

    app = express()
    app.use(express.json())
    app.use('/api/v1', changeOrdersRouter)
    app.use('/api/v1', costControlRouter)
    app.use('/api/v1', notificationsRouter)

    await query(`INSERT INTO tenants (id, name, slug, status) VALUES ($1,'IT Change Orders','it-change-orders','active')
                 ON CONFLICT (id) DO UPDATE SET status = 'active'`, [TENANT])
    await query(`INSERT INTO users (id, tenant_id, email, display_name, password_hash, role, is_active)
                 VALUES ($1,$2,'it-owner-co@example.test','IT Owner CO','x','owner',true)
                 ON CONFLICT (id) DO UPDATE SET role = 'owner', is_active = true`, [OWNER, TENANT])
    await query(`INSERT INTO projects (id, tenant_id, code, name) VALUES
                   ($1,$4,'IT-CO-01','IT New Project'), ($2,$4,'IT-CO-02','IT Old Project'), ($3,$4,'IT-CO-03','IT Busy Project'), ($5,$4,'IT-CO-04','IT Alert Project')
                 ON CONFLICT (id) DO NOTHING`, [NEW_PRJ, OLD_PRJ, BUSY_PRJ, TENANT, ALERT_PRJ])
    await cleanUp()
    await query(`INSERT INTO schedule_tasks (id, tenant_id, project_id, name) VALUES ($1,$2,$3,'Set switchgear')`, [TASK, TENANT, NEW_PRJ])
  })

  afterAll(async () => {
    await cleanUp()
    await closePools()
  })

  async function cleanUp(): Promise<void> {
    for (const table of ['change_orders', 'evm_actuals', 'evm_baselines', 'schedule_tasks', 'notifications']) {
      await query(`DELETE FROM ${table} WHERE tenant_id = $1`, [TENANT])
    }
  }

  const create = (projectId: string, body: Record<string, unknown>) =>
    request(app).post(`/api/v1/projects/${projectId}/change-orders`).send(body)
  const act = (id: string, verb: string, body: Record<string, unknown> = {}) =>
    request(app).post(`/api/v1/change-orders/${id}/${verb}`).send(body)
  const costs = async (projectId: string) =>
    (await request(app).get(`/api/v1/projects/${projectId}/cost-control`)).body.snapshot

  it('numbers a new project from 1 and saves what was entered', async () => {
    const first = await create(NEW_PRJ, {
      title: 'Upsize switchgear', type: 'cost', costImpact: 12500.5, scheduleImpactDays: 6, reason: 'Owner request',
    })
    expect(first.status).toBe(201)
    expect(first.body.changeOrder).toMatchObject({
      coNumber: 1, title: 'Upsize switchgear', type: 'cost', status: 'draft',
      costImpact: 12500.5, scheduleImpactDays: 6, reason: 'Owner request', createdBy: OWNER,
    })

    const second = await create(NEW_PRJ, { title: 'Reroute duct bank' })
    expect(second.body.changeOrder.coNumber).toBe(2)
  })

  it('goes from draft to approved, raising the budget but not the actual cost', async () => {
    const { body } = await create(NEW_PRJ, { title: 'Added UPS', costImpact: 80000, scheduleImpactDays: 3 })
    const id = body.changeOrder.id as string

    const edited = await request(app).patch(`/api/v1/change-orders/${id}`).send({ type: 'scope_time_cost', costImpact: 85000 })
    expect(edited.body.changeOrder).toMatchObject({ type: 'scope_time_cost', costImpact: 85000, title: 'Added UPS' })

    expect((await act(id, 'tasks', { taskIds: [TASK] })).status).toBe(201)
    expect((await request(app).get(`/api/v1/change-orders/${id}/tasks`)).body.tasks).toHaveLength(1)
    expect((await request(app).get(`/api/v1/change-orders/${id}`)).body.changeOrder.linkedTaskCount).toBe(1)
    expect((await request(app).delete(`/api/v1/change-orders/${id}/tasks/${TASK}`)).status).toBe(204)

    expect((await act(id, 'submit')).body.changeOrder).toMatchObject({ status: 'submitted', submittedBy: OWNER })
    const approved = await act(id, 'approve', { reviewNotes: 'Agreed on site' })
    expect(approved.status).toBe(200)
    expect(approved.body.changeOrder).toMatchObject({ status: 'approved', reviewedBy: OWNER, reviewNotes: 'Agreed on site' })

    // An approval is agreed money, not spent money. Actual cost comes from cost
    // entries, timesheets and recorded actuals.
    expect(await costs(NEW_PRJ)).toMatchObject({ approvedCo: 85000, revisedBudget: 85000, acwp: 0 })

    const summary = await request(app).get(`/api/v1/projects/${NEW_PRJ}/change-orders/summary`)
    expect(summary.body.summary).toMatchObject({ approvedCostImpact: 85000, approvedScheduleImpact: 3 })
    const listed = await request(app).get(`/api/v1/projects/${NEW_PRJ}/change-orders?status=approved&type=scope_time_cost`)
    expect(listed.body.items.map((c: { id: string }) => c.id)).toEqual([id])

    expect((await act(id, 'void')).status).toBe(200)
    expect(await costs(NEW_PRJ)).toMatchObject({ approvedCo: 0, revisedBudget: 0, acwp: 0 })
  })

  it('can be rejected, then voided', async () => {
    const { body } = await create(NEW_PRJ, { title: 'Credit for deleted lighting', costImpact: -4200 })
    const id = body.changeOrder.id as string
    await act(id, 'submit')
    expect((await act(id, 'reject')).body.changeOrder.status).toBe('rejected')
    expect((await act(id, 'void')).body.changeOrder.status).toBe('void')
  })

  it('carries on after numbers written by the old budget page, and leaves them alone', async () => {
    await query(`INSERT INTO change_orders (tenant_id, project_id, co_number, title) VALUES
                   ($1,$2,'PCO-001','Old one'), ($1,$2,'OCO-012','Old twelve')`, [TENANT, OLD_PRJ])

    expect((await create(OLD_PRJ, { title: 'New one' })).body.changeOrder.coNumber).toBe(13)

    const { body } = await request(app).get(`/api/v1/projects/${OLD_PRJ}/change-orders`)
    expect(body.items.map((c: { coNumber: number }) => c.coNumber).sort((a: number, b: number) => a - b)).toEqual([1, 12, 13])
    const { rows } = await query(`SELECT co_number FROM change_orders WHERE project_id=$1 ORDER BY created_at, co_number`, [OLD_PRJ])
    expect(rows.map(r => r['co_number'])).toEqual(['OCO-012', 'PCO-001', '13'])
  })

  it('gives each a different number when several are saved at once', async () => {
    const saved = await Promise.all(Array.from({ length: 12 }, (_, i) => create(BUSY_PRJ, { title: `Change ${i + 1}` })))
    expect(saved.map(r => r.status)).toEqual(Array(12).fill(201))
    expect(saved.map(r => r.body.changeOrder.coNumber).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
  })

  it('shows the latest ones on the cost dashboard once there are more than nine', async () => {
    for (let i = 13; i <= 22; i++) await create(BUSY_PRJ, { title: `Change ${i}` })
    expect((await costs(BUSY_PRJ)).recentCOs.map((c: { coNumber: number }) => c.coNumber)).toEqual([22, 21, 20, 19, 18, 17, 16, 15, 14, 13])
  })

  it('raises a budget alert on real spending, however many change orders there are', async () => {
    // Two active baselines happen: creating one does not retire the last.
    await query(`INSERT INTO evm_baselines (tenant_id, project_id, name, bac, start_date, finish_date, created_at) VALUES
                   ($1,$2,'Original',1000000,'2026-10-01','2027-10-01','2026-10-01'),
                   ($1,$2,'Rebaseline',1000000,'2026-10-01','2027-10-01','2026-11-01')`, [TENANT, ALERT_PRJ])
    const spend = (amount: number) =>
      query(`INSERT INTO evm_actuals (tenant_id, project_id, period_date, amount) VALUES ($1,$2,'2026-12-01',$3)`, [TENANT, ALERT_PRJ, amount])
    const budgetAlerts = async () => {
      expect((await request(app).post('/api/v1/notifications/scan')).status).toBe(200)
      const { rows } = await query(`SELECT priority, title, body FROM notifications WHERE tenant_id=$1 AND category='budget'`, [TENANT])
      return rows
    }

    const { body } = await create(ALERT_PRJ, { title: 'Bigger slug catcher', costImpact: 50000 })
    await act(body.changeOrder.id, 'submit')
    await act(body.changeOrder.id, 'approve')
    for (let i = 0; i < 11; i++) await create(ALERT_PRJ, { title: `Draft ${i}` })

    await spend(40000); await spend(60000)
    expect(await budgetAlerts(), '10% spent is not an alert').toEqual([])

    await spend(900000)
    expect(await budgetAlerts()).toEqual([{
      priority: 'high', title: 'Budget at 95%: IT Alert Project',
      body: 'ACWP $1,000,000 is approaching revised budget $1,050,000.',
    }])
  })
})
