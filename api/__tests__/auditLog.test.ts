/**
 * The audit log must name the record that changed.
 *
 * Express strips the mount path from `req.path` while a mounted router runs, so
 * a path read when the response is sent is not the path the client called. Most
 * rows were logged as 'unknown' with no resource_id, and webhook event names,
 * which are built from the same value, were wrong with them.
 *
 * These tests send real requests through routers mounted the two ways
 * api/server.ts mounts them: under their own prefix, and under /api/v1.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

const h = vi.hoisted(() => ({ tenantQuery: vi.fn(), emitEvent: vi.fn() }))
vi.mock('../db/pool', () => ({ tenantQuery: h.tenantQuery }))
vi.mock('../services/webhookDispatch', () => ({ emitEvent: h.emitEvent }))

import express, { Router } from 'express'
import request from 'supertest'
import { auditLog } from '../middleware/auditLog'

const TENANT  = '10000000-0000-4000-8000-000000000001'
const USER    = '20000000-0000-4000-8000-000000000001'
const PROJECT = '30000000-0000-4000-8000-000000000001'
const PO      = '40000000-0000-4000-8000-000000000001'
const CREATED = '50000000-0000-4000-8000-000000000001'

/** Identity is set inside the router, as requireAuth and requireTenant do. */
function router(): Router {
  const r = Router()
  r.use((req, _res, next) => { Object.assign(req, { tenantId: TENANT, auth: { sub: USER } }); next() })
  return r
}

function makeApp() {
  const app = express()
  app.use(express.json())
  app.use(auditLog)

  const orders = router()
  orders.post('/',                     (_q, res) => { res.status(201).json({ data: { id: CREATED } }) })
  orders.patch('/:id',                 (_q, res) => { res.json({ data: { id: PO } }) })
  orders.post('/:id/issue',            (_q, res) => { res.json({ data: { id: PO } }) })
  orders.post('/:id/provision',        (_q, res) => { res.status(201).json({ data: { id: PO } }) })
  orders.post('/:id/fail',             (_q, res) => { res.status(409).json({ error: 'conflict' }) })
  app.use('/api/v1/purchase-orders', orders)

  const nested = router()
  nested.post('/projects/:projectId/claims',       (_q, res) => { res.status(201).json({ claim: { id: CREATED } }) })
  nested.post('/projects/:projectId/evm/actuals',  (_q, res) => { res.status(201).json({ actual: { id: CREATED } }) })
  nested.post('/projects/:projectId/members',      (_q, res) => { res.status(201).json({ data: { user_id: USER } }) })
  nested.post('/projects/:projectId/advance',      (_q, res) => { res.json({ data: { phase: 'design' } }) })
  nested.put('/projects/:projectId/gates/:key',    (_q, res) => { res.json({ data: {} }) })
  nested.delete('/projects/:projectId/claims/:id', (_q, res) => { res.json({ data: { ok: true } }) })
  nested.post('/ops/freeze',                       (_q, res) => { res.json({ data: { frozen: true } }) })
  nested.post('/runbooks',                         (_q, res) => { res.status(201).json({ data: { runbook_id: CREATED } }) })
  app.use('/api/v1', nested)
  return app
}

/** What the last write logged, checked against the webhook event sent with it. */
function logged() {
  expect(h.tenantQuery).toHaveBeenCalledTimes(1)
  const [tenant, , params] = h.tenantQuery.mock.calls[0] as [string, string, unknown[]]
  const [userId, action, resource, resourceId] = params
  expect([tenant, userId]).toEqual([TENANT, USER])
  expect(h.emitEvent).toHaveBeenCalledTimes(1)
  expect(h.emitEvent).toHaveBeenCalledWith(TENANT, `${resource}.${action}`, expect.objectContaining({ resourceId }))
  return { action, resource, resourceId }
}

beforeEach(() => {
  h.tenantQuery.mockReset().mockResolvedValue({ rows: [] })
  h.emitEvent.mockReset()
})

describe('audit log — a record the request created', () => {
  it.each([
    ['/api/v1/purchase-orders',                  'purchase-orders'],
    [`/api/v1/projects/${PROJECT}/claims`,       'claims'],
    [`/api/v1/projects/${PROJECT}/evm/actuals`,  'actuals'],
  ])('POST %s names the new record', async (path, resource) => {
    await request(makeApp()).post(path).send({ a: 1 }).expect(201)
    expect(logged()).toEqual({ action: 'create', resource, resourceId: CREATED })
  })
})

describe('audit log — a record the request acted on', () => {
  it.each([
    ['patch',  `/api/v1/purchase-orders/${PO}`,                'purchase-orders', PO],
    ['post',   `/api/v1/purchase-orders/${PO}/issue`,          'purchase-orders', PO],
    ['post',   `/api/v1/purchase-orders/${PO}/provision`,      'purchase-orders', PO],
    ['post',   `/api/v1/projects/${PROJECT}/advance`,          'projects',        PROJECT],
    ['post',   `/api/v1/projects/${PROJECT}/members`,          'projects',        PROJECT],
    ['put',    `/api/v1/projects/${PROJECT}/gates/start`,      'projects',        PROJECT],
  ] as const)('%s %s is an update to it, not a create', async (method, path, resource, resourceId) => {
    await request(makeApp())[method](path).send({ a: 1 })
    expect(logged()).toEqual({ action: 'update', resource, resourceId })
  })

  it('names the nested record, not the project, on delete', async () => {
    await request(makeApp()).delete(`/api/v1/projects/${PROJECT}/claims/${PO}`).expect(200)
    expect(logged()).toEqual({ action: 'delete', resource: 'claims', resourceId: PO })
  })

  it('ignores the query string, a trailing slash and letter case', async () => {
    await request(makeApp()).patch(`/API/v1/Purchase-Orders/${PO.toUpperCase()}/?dry=1`).send({ a: 1 }).expect(200)
    expect(logged()).toEqual({ action: 'update', resource: 'purchase-orders', resourceId: PO })
  })
})

describe('audit log — no single record', () => {
  it.each([['/api/v1/ops/freeze', 'ops'], ['/api/v1/runbooks', 'runbooks']])(
    'POST %s names the area and leaves the id empty', async (path, resource) => {
      await request(makeApp()).post(path).send({ a: 1 })
      expect(logged()).toEqual({ action: 'create', resource, resourceId: null })
    })
})

it('says which operation ran, so an approval is not mistaken for a rejection', async () => {
  const newData = () => JSON.parse(String((h.tenantQuery.mock.calls.at(-1) as [string, string, unknown[]])[2][4]))
  const app = makeApp()
  await request(app).post(`/api/v1/purchase-orders/${PO}/issue`).send({ note: 'ok', api_key: 'x' })
  expect(newData()).toEqual({ note: 'ok', api_key: '[redacted]', _operation: 'issue' })
  await request(app).post('/api/v1/ops/freeze')
  expect(newData()).toEqual({ _operation: 'freeze' })
  await request(app).post('/api/v1/purchase-orders').send({ a: 1 })
  expect(newData()).toEqual({ a: 1 })
})

it('logs nothing for a refused write', async () => {
  await request(makeApp()).post(`/api/v1/purchase-orders/${PO}/fail`).send({}).expect(409)
  expect(h.tenantQuery).not.toHaveBeenCalled()
  expect(h.emitEvent).not.toHaveBeenCalled()
})
