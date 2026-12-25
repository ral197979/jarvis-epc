/**
 * Denver Engineering — Procurement Routes
 * ──────────────────────────────────
 * v4.26.0 | Vendors, Purchase Orders, RFIs, Submittals
 *
 * Routes:
 *   /api/v1/vendors          — GET, POST, PATCH /:id, DELETE /:id
 *                               GET/POST /:id/prequalifications, POST /prequalifications/:id/decide
 *   /api/v1/purchase-orders  — GET, POST, PATCH /:id, POST /:id/{approve,issue,cancel,waive-factory-test}
 *                               GET/POST /:id/milestones, PATCH /:id/milestones/:kind
 *   /api/v1/rfis             — GET, POST, PATCH /:id, POST /:id/respond
 *   /api/v1/submittals       — GET, POST, PATCH /:id, POST /:id/review
 */

import { Router, Response } from 'express'
import { tenantQuery } from '../db/pool'
import { requireAuth, AuthenticatedRequest } from '../auth'
import { requireTenant, TenantRequest } from '../middleware/tenant'
import { slog } from '../../src/modules/observability/index'
import { resolveCurrentUser } from '../authz/currentUser'
import { projectScopeSql, requireRecordScope, requireBodyProjectScope, collectionScopeSql, collectionScopeParams } from '../authz/recordScope'
import { requireCapability } from '../authz/requireCapability'
import { guardTransitionOwnedState } from '../authz/transitionStates'
import { createAction } from '../services/actionService'  // v4.33.0 Ava
import {
  createPurchaseOrder, updatePurchaseOrder, issuePurchaseOrder, cancelPurchaseOrder,
  listMilestones, trackMilestones, updateMilestone, waiveFactoryTest,
} from '../services/procurement/purchaseOrderService'
import { listPrequalifications, addPrequalification, decidePrequalification } from '../services/procurement/bidEvaluationService'
import { handle } from './epcHandler'

type Req = AuthenticatedRequest & TenantRequest

// ─── Shared ───────────────────────────────────────────────────────────────────

function _pagination(q: Record<string, unknown>) {
  const page  = Math.max(1, parseInt(String(q['page']  ?? '1'),  10))
  const limit = Math.min(100, Math.max(1, parseInt(String(q['limit'] ?? '25'), 10)))
  return { page, limit, offset: (page - 1) * limit }
}

function _authMiddleware() { return [requireAuth as never, requireTenant() as never] }

// ═══════════════════════════════════════════════════════════════════════════════
// VENDORS
// ═══════════════════════════════════════════════════════════════════════════════

export const vendorsRouter = Router()
vendorsRouter.use(..._authMiddleware())

vendorsRouter.get('/', requireCapability('procurement.view') as never, async (req: Req, res: Response) => {
  const { tenantId } = req
  if (!tenantId) { res.status(400).json({ error: 'tenant_required' }); return }

  const { page, limit, offset } = _pagination(req.query as Record<string, unknown>)
  const { status, type, search } = req.query as Record<string, string>

  const conds: string[] = []
  const vals:  unknown[] = []
  let i = 1

  if (status) { conds.push(`status = $${i++}`); vals.push(status) }
  if (type)   { conds.push(`type = $${i++}`);   vals.push(type) }
  if (search) { conds.push(`(name ILIKE $${i} OR code ILIKE $${i} OR email ILIKE $${i})`); vals.push(`%${search}%`); i++ }

  const where = conds.length ? `AND ${conds.join(' AND ')}` : ''

  const [data, count] = await Promise.all([
    tenantQuery(tenantId, `
      SELECT *, (SELECT COUNT(*) FROM purchase_orders WHERE vendor_id = vendors.id) AS po_count
      FROM vendors
      WHERE tenant_id = current_setting('app.current_tenant_id',true)::uuid ${where}
      ORDER BY name ASC LIMIT $${i} OFFSET $${i+1}
    `, [...vals, limit, offset]),
    tenantQuery<{ count: string }>(tenantId, `
      SELECT COUNT(*)::text AS count FROM vendors
      WHERE tenant_id = current_setting('app.current_tenant_id',true)::uuid ${where}
    `, vals),
  ])

  const total = parseInt(count.rows[0]?.count ?? '0', 10)
  res.json({ data: data.rows, meta: { page, limit, total, pages: Math.ceil(total / limit) } })
})

vendorsRouter.get('/:id', requireCapability('procurement.view') as never, async (req: Req, res: Response) => {
  const { tenantId } = req
  if (!tenantId) { res.status(400).json({ error: 'tenant_required' }); return }

  const result = await tenantQuery(tenantId, `
    SELECT v.*,
      (SELECT COUNT(*) FROM purchase_orders WHERE vendor_id = v.id) AS po_count,
      (SELECT COALESCE(SUM(total_amount),0) FROM purchase_orders WHERE vendor_id = v.id AND status NOT IN ('cancelled')) AS total_committed,
      ab.display_name AS approved_by_name
    FROM vendors v
    LEFT JOIN users ab ON ab.id = v.approved_by
    WHERE v.id = $1 AND v.tenant_id = current_setting('app.current_tenant_id',true)::uuid
  `, [req.params['id']])

  if (!result.rows[0]) { res.status(404).json({ error: 'not_found' }); return }
  res.json({ data: result.rows[0] })
})

vendorsRouter.post('/', requireCapability('procurement.write') as never, guardTransitionOwnedState('vendors') as never, handle(async (c) => {
  const b = c.raw
  const code = c.body.requiredText('code', 50), name = c.body.requiredText('name', 255)
  const result = await tenantQuery(c.tenantId, `
    INSERT INTO vendors (tenant_id,code,name,type,status,country,address,primary_contact,email,phone,website,tax_id,payment_terms,currency,categories,metadata)
    VALUES (current_setting('app.current_tenant_id',true)::uuid,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
    RETURNING *
  `, [code,name,b['type']??null,b['status']??'prospect',b['country']??null,b['address']??null,b['primary_contact']??null,b['email']??null,b['phone']??null,b['website']??null,b['tax_id']??null,b['payment_terms']??null,b['currency']??'USD',b['categories']??[],JSON.stringify(b['metadata']??{})])
  return result.rows[0]
}, 201))

vendorsRouter.patch('/:id', requireCapability('procurement.write') as never, guardTransitionOwnedState('vendors') as never, async (req: Req, res: Response) => {
  const { tenantId } = req
  if (!tenantId) { res.status(400).json({ error: 'tenant_required' }); return }

  const fields = ['name','type','status','country','address','primary_contact','email','phone','website','tax_id','payment_terms','currency','categories','rating','metadata']
  const sets: string[] = []; const vals: unknown[] = []; let i = 1
  for (const f of fields) {
    if (Object.prototype.hasOwnProperty.call(req.body, f)) {
      sets.push(`${f} = $${i++}`)
      vals.push(f === 'metadata' ? JSON.stringify(req.body[f]) : req.body[f])
    }
  }
  if (!sets.length) { res.status(422).json({ error: 'validation', message: 'No valid fields' }); return }

  vals.push(req.params['id'])
  const result = await tenantQuery(tenantId, `
    UPDATE vendors SET ${sets.join(',')}
    WHERE id = $${i} AND tenant_id = current_setting('app.current_tenant_id',true)::uuid RETURNING *
  `, vals)
  if (!result.rows[0]) { res.status(404).json({ error: 'not_found' }); return }
  res.json({ data: result.rows[0] })
})

/**
 * Canonical vendor approval (ADR-014 Phase 2A-2).
 *
 * The generic PATCH used to stamp approved_by/approved_at whenever the body said
 * `status: 'approved'` — an approval, recorded as one, with no approval
 * authority required. Qualifying a vendor decides who the business may buy from,
 * so it belongs on its own route behind procurement.approve.
 */
vendorsRouter.post('/:id/approve', requireCapability('procurement.approve') as never, async (req: Req, res: Response) => {
  const { tenantId } = req
  if (!tenantId) { res.status(400).json({ error: 'tenant_required' }); return }

  const result = await tenantQuery(tenantId, `
    UPDATE vendors SET status = 'approved', approved_by = $1, approved_at = NOW()
    WHERE id = $2 AND status <> 'approved'
      AND tenant_id = current_setting('app.current_tenant_id',true)::uuid
    RETURNING *
  `, [req.auth?.sub ?? null, req.params['id']])

  if (!result.rows[0]) { res.status(404).json({ error: 'not_found', message: 'Vendor not found or already approved.' }); return }
  slog('INFO', 'procurement', '[vendor] Approved', { tenantId, vendorId: req.params['id'], by: req.auth?.sub })
  res.json({ data: result.rows[0] })
})

// ─── Prequalification ─────────────────────────────────────────────────────────

vendorsRouter.get('/:id/prequalifications', requireCapability('procurement.view') as never,
  handle(async (c) => listPrequalifications(c.tenantId, c.param('id'))))

vendorsRouter.post('/:id/prequalifications', requireCapability('procurement.write') as never,
  handle(async (c) => addPrequalification(c.tenantId, c.param('id'), c.userId, c.body), 201))

vendorsRouter.post('/prequalifications/:id/decide', requireCapability('procurement.approve') as never,
  handle(async (c) => decidePrequalification(c.tenantId, c.param('id'), c.userId, c.body)))

// ═══════════════════════════════════════════════════════════════════════════════
// PURCHASE ORDERS
// ═══════════════════════════════════════════════════════════════════════════════

// As text, or a server east of UTC reports the day before.
const PO_DAYS = ['required_date', 'issued_date', 'delivery_date'].map(d => `po.${d}::text AS ${d}`).join(', ')

export const purchaseOrdersRouter = Router()
purchaseOrdersRouter.use(..._authMiddleware())

purchaseOrdersRouter.get('/', requireCapability('procurement.view') as never, async (req: Req, res: Response) => {
  const { tenantId } = req
  if (!tenantId) { res.status(400).json({ error: 'tenant_required' }); return }

  const { page, limit, offset } = _pagination(req.query as Record<string, unknown>)
  const { status, project_id, vendor_id, search } = req.query as Record<string, string>

  const conds: string[] = []; const vals: unknown[] = []; let i = 1
  if (status)     { conds.push(`po.status = $${i++}`);     vals.push(status) }
  if (project_id) { conds.push(`po.project_id = $${i++}`); vals.push(project_id) }
  if (vendor_id)  { conds.push(`po.vendor_id = $${i++}`);  vals.push(vendor_id) }
  if (search)     { conds.push(`(po.po_number ILIKE $${i} OR po.title ILIKE $${i})`); vals.push(`%${search}%`); i++ }

  const where = conds.length ? `AND ${conds.join(' AND ')}` : ''

  // ADR-014 Phase 3F. `purchase_orders.project_id` is NOT NULL, so the resource
  // is PROJECT_REQUIRED and every row needs live membership of its project. The
  // predicate is ANDed outside the caller's filters, so `?project_id=` narrows
  // the authorized set and cannot widen it (§30), and it is applied before
  // LIMIT so the page and the total describe the same set (§14, §15).
  const principal = await resolveCurrentUser(req)
  if (!principal) { res.status(401).json({ error: 'unauthenticated' }); return }
  const scope = collectionScopeSql(principal, 'purchase_orders', 'po.project_id', `$${i}`)
  const scopeVals = collectionScopeParams(principal, 'purchase_orders')
  const j = i + scopeVals.length

  const [data, count] = await Promise.all([
    tenantQuery(tenantId, `
      SELECT po.*, ${PO_DAYS}, v.name AS vendor_name, p.code AS project_code, p.name AS project_name,
             ab.display_name AS approved_by_name
      FROM purchase_orders po
      JOIN vendors v ON v.id = po.vendor_id
      JOIN projects p ON p.id = po.project_id
      LEFT JOIN users ab ON ab.id = po.approved_by
      WHERE po.tenant_id = current_setting('app.current_tenant_id',true)::uuid ${where}
      ${scope}
      ORDER BY po.created_at DESC LIMIT $${j} OFFSET $${j+1}
    `, [...vals, ...scopeVals, limit, offset]),
    tenantQuery<{ count: string }>(tenantId, `
      SELECT COUNT(*)::text AS count FROM purchase_orders po
      WHERE po.tenant_id = current_setting('app.current_tenant_id',true)::uuid ${where}
      ${scope}
    `, [...vals, ...scopeVals]),
  ])

  const total = parseInt(count.rows[0]?.count ?? '0', 10)
  res.json({ data: data.rows, meta: { page, limit, total, pages: Math.ceil(total / limit) } })
})

purchaseOrdersRouter.get('/:id', requireCapability('procurement.view') as never, requireRecordScope('purchase_orders') as never, async (req: Req, res: Response) => {
  const { tenantId } = req
  if (!tenantId) { res.status(400).json({ error: 'tenant_required' }); return }

  const result = await tenantQuery(tenantId, `
    SELECT po.*, ${PO_DAYS}, v.name AS vendor_name, v.email AS vendor_email,
           p.code AS project_code, p.name AS project_name,
           c.contract_number, ab.display_name AS approved_by_name
    FROM purchase_orders po
    JOIN vendors v ON v.id = po.vendor_id
    JOIN projects p ON p.id = po.project_id
    LEFT JOIN contracts c ON c.id = po.contract_id
    LEFT JOIN users ab ON ab.id = po.approved_by
    WHERE po.id = $1 AND po.tenant_id = current_setting('app.current_tenant_id',true)::uuid
  `, [req.params['id']])

  if (!result.rows[0]) { res.status(404).json({ error: 'not_found' }); return }
  res.json({ data: result.rows[0] })
})

purchaseOrdersRouter.post('/', requireCapability('procurement.write') as never, requireBodyProjectScope('project_id') as never, guardTransitionOwnedState('purchase_orders') as never,
  handle(async (c) => createPurchaseOrder(c.tenantId, c.userId, c.body, c.raw), 201))

purchaseOrdersRouter.patch('/:id', requireCapability('procurement.write') as never, requireRecordScope('purchase_orders') as never, guardTransitionOwnedState('purchase_orders') as never,
  handle(async (c) => updatePurchaseOrder(c.tenantId, c.param('id'), c.body, c.raw)))

purchaseOrdersRouter.post('/:id/approve', requireCapability('procurement.approve') as never, requireRecordScope('purchase_orders') as never, async (req: Req, res: Response) => {
  const { tenantId } = req
  if (!tenantId) { res.status(400).json({ error: 'tenant_required' }); return }

  const result = await tenantQuery(tenantId, `
    UPDATE purchase_orders
    SET status = 'approved', approved_by = $1, approved_at = NOW()
    WHERE id = $2
      AND status = 'pending_approval'
      AND tenant_id = current_setting('app.current_tenant_id',true)::uuid
    RETURNING *
  `, [req.auth?.sub, req.params['id']])

  if (!result.rows[0]) {
    res.status(409).json({ error: 'conflict', message: 'PO not in pending_approval status or not found.' }); return
  }
  slog('INFO', 'procurement', '[po] Approved', { tenantId, poId: req.params['id'], by: req.auth?.sub })
  res.json({ data: result.rows[0] })
})

purchaseOrdersRouter.post('/:id/issue', requireCapability('procurement.write') as never, requireRecordScope('purchase_orders') as never,
  handle(async (c) => issuePurchaseOrder(c.tenantId, c.param('id'), c.body)))

purchaseOrdersRouter.post('/:id/cancel', requireCapability('procurement.approve') as never, requireRecordScope('purchase_orders') as never,
  handle(async (c) => cancelPurchaseOrder(c.tenantId, c.param('id'), c.body)))

purchaseOrdersRouter.get('/:id/milestones', requireCapability('procurement.view') as never, requireRecordScope('purchase_orders') as never,
  handle(async (c) => listMilestones(c.tenantId, c.param('id'))))

purchaseOrdersRouter.post('/:id/milestones', requireCapability('procurement.write') as never, requireRecordScope('purchase_orders') as never,
  handle(async (c) => trackMilestones(c.tenantId, c.param('id')), 201))

purchaseOrdersRouter.patch('/:id/milestones/:kind', requireCapability('procurement.write') as never, requireRecordScope('purchase_orders') as never,
  handle(async (c) => updateMilestone(c.tenantId, c.param('id'), c.param('kind'), c.userId, c.body)))

purchaseOrdersRouter.post('/:id/waive-factory-test', requireCapability('procurement.approve') as never, requireRecordScope('purchase_orders') as never,
  handle(async (c) => waiveFactoryTest(c.tenantId, c.param('id'), c.userId, c.body)))

// ═══════════════════════════════════════════════════════════════════════════════
// RFIs
// ═══════════════════════════════════════════════════════════════════════════════

export const rfisRouter = Router()
rfisRouter.use(..._authMiddleware())

rfisRouter.get('/', requireCapability('construction.view') as never, async (req: Req, res: Response) => {
  const { tenantId } = req
  if (!tenantId) { res.status(400).json({ error: 'tenant_required' }); return }

  // v4.31.0 TS fix: `page` unused — pagination uses limit/offset directly
  const { limit, offset } = _pagination(req.query as Record<string, unknown>)
  const { status, project_id, priority } = req.query as Record<string, string>

  const conds: string[] = []; const vals: unknown[] = []; let i = 1
  if (status)     { conds.push(`r.status = $${i++}`);     vals.push(status) }
  if (project_id) { conds.push(`r.project_id = $${i++}`); vals.push(project_id) }
  if (priority)   { conds.push(`r.priority = $${i++}`);   vals.push(priority) }

  const where = conds.length ? `AND ${conds.join(' AND ')}` : ''

  // ADR-014 Phase 3B — record scope, applied in SQL.
  //
  // `?project_id=` is an optional FILTER, so it cannot be the scope: without it
  // this route would return every RFI in the tenant. The membership predicate
  // is therefore ANDed unconditionally and outside the caller's filters, which
  // means naming another team's project narrows to nothing rather than
  // widening (§28). The query already joins `projects p`, which the shared
  // predicate correlates on.
  const principal = await resolveCurrentUser(req)
  if (!principal) { res.status(401).json({ error: 'unauthenticated' }); return }
  const scope = projectScopeSql(principal, `$${i}`)
  const scopeVals = scope ? [principal.id] : []
  const j = i + scopeVals.length

  const data = await tenantQuery(tenantId, `
    SELECT r.*, p.code AS project_code,
           rb.display_name AS raised_by_name, at.display_name AS assigned_to_name
    FROM rfis r
    JOIN projects p ON p.id = r.project_id
    LEFT JOIN users rb ON rb.id = r.raised_by
    LEFT JOIN users at ON at.id = r.assigned_to
    WHERE r.tenant_id = current_setting('app.current_tenant_id',true)::uuid ${where}
    ${scope}
    ORDER BY r.created_at DESC LIMIT $${j} OFFSET $${j+1}
  `, [...vals, ...scopeVals, limit, offset])

  res.json({ data: data.rows })
})

rfisRouter.post('/', requireCapability('construction.write') as never, async (req: Req, res: Response) => {
  const { tenantId } = req
  if (!tenantId) { res.status(400).json({ error: 'tenant_required' }); return }
  const b = req.body as Record<string, unknown>
  if (!b['project_id'] || !b['rfi_number'] || !b['title']) {
    res.status(422).json({ error: 'validation', message: 'project_id, rfi_number, title required' }); return
  }

  const result = await tenantQuery(tenantId, `
    INSERT INTO rfis (tenant_id,project_id,rfi_number,title,description,status,priority,discipline,raised_by,assigned_to,due_date,metadata)
    VALUES (current_setting('app.current_tenant_id',true)::uuid,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
    RETURNING *
  `, [b['project_id'],b['rfi_number'],b['title'],b['description']??null,'open',b['priority']??'medium',b['discipline']??null,req.auth?.sub??null,b['assigned_to']??null,b['due_date']??null,JSON.stringify(b['metadata']??{})])
  const row = result.rows[0]
  // Ava Phase 1B: emit unified action (fire-and-forget, non-blocking)
  void createAction(tenantId, {
    title:               `RFI ${row.rfi_number}: ${row.title}`,
    action_type:         'RFI',
    source_module:       'rfis',
    source_id:           row.id,
    project_id:          row.project_id,
    priority:            (row.priority as 'low'|'medium'|'high'|'critical') ?? 'medium',
    assigned_to_user_id: row.assigned_to ?? null,
    created_by:          req.auth?.sub ?? null,
  })
  res.status(201).json({ data: row })
})

rfisRouter.post('/:id/respond', requireCapability('construction.write') as never, requireRecordScope('rfi') as never, async (req: Req, res: Response) => {
  const { tenantId } = req
  if (!tenantId) { res.status(400).json({ error: 'tenant_required' }); return }
  const { response } = req.body as { response?: string }
  if (!response) { res.status(422).json({ error: 'validation', message: 'response text required' }); return }

  const result = await tenantQuery(tenantId, `
    UPDATE rfis SET status='answered', response=$1, response_by=$2, responded_at=NOW()
    WHERE id = $3 AND tenant_id = current_setting('app.current_tenant_id',true)::uuid RETURNING *
  `, [response, req.auth?.sub, req.params['id']])
  if (!result.rows[0]) { res.status(404).json({ error: 'not_found' }); return }
  res.json({ data: result.rows[0] })
})

// ═══════════════════════════════════════════════════════════════════════════════
// SUBMITTALS
// ═══════════════════════════════════════════════════════════════════════════════

export const submittalsRouter = Router()
submittalsRouter.use(..._authMiddleware())

submittalsRouter.get('/', requireCapability('construction.view') as never, async (req: Req, res: Response) => {
  const { tenantId } = req
  if (!tenantId) { res.status(400).json({ error: 'tenant_required' }); return }

  // v4.31.0 TS fix: `page` unused — pagination uses limit/offset directly
  const { limit, offset } = _pagination(req.query as Record<string, unknown>)
  const { status, project_id } = req.query as Record<string, string>

  const conds: string[] = []; const vals: unknown[] = []; let i = 1
  if (status)     { conds.push(`s.status = $${i++}`);     vals.push(status) }
  if (project_id) { conds.push(`s.project_id = $${i++}`); vals.push(project_id) }

  const where = conds.length ? `AND ${conds.join(' AND ')}` : ''

  // ADR-014 Phase 3B — same record-scope contract as the RFI collection above:
  // ?project_id is a filter, membership is the mandatory outer predicate.
  const principal = await resolveCurrentUser(req)
  if (!principal) { res.status(401).json({ error: 'unauthenticated' }); return }
  const scope = projectScopeSql(principal, `$${i}`)
  const scopeVals = scope ? [principal.id] : []
  const j = i + scopeVals.length

  const data = await tenantQuery(tenantId, `
    SELECT s.*, p.code AS project_code,
           sb.display_name AS submitted_by_name, rv.display_name AS reviewed_by_name
    FROM submittals s
    JOIN projects p ON p.id = s.project_id
    LEFT JOIN users sb ON sb.id = s.submitted_by
    LEFT JOIN users rv ON rv.id = s.reviewed_by
    WHERE s.tenant_id = current_setting('app.current_tenant_id',true)::uuid ${where}
    ${scope}
    ORDER BY s.created_at DESC LIMIT $${j} OFFSET $${j+1}
  `, [...vals, ...scopeVals, limit, offset])

  res.json({ data: data.rows })
})

submittalsRouter.post('/', requireCapability('construction.write') as never, async (req: Req, res: Response) => {
  const { tenantId } = req
  if (!tenantId) { res.status(400).json({ error: 'tenant_required' }); return }
  const b = req.body as Record<string, unknown>
  if (!b['project_id'] || !b['submittal_number'] || !b['title']) {
    res.status(422).json({ error: 'validation', message: 'project_id, submittal_number, title required' }); return
  }

  const result = await tenantQuery(tenantId, `
    INSERT INTO submittals (tenant_id,project_id,submittal_number,title,type,status,discipline,spec_section,submitted_by,due_date,metadata)
    VALUES (current_setting('app.current_tenant_id',true)::uuid,$1,$2,$3,$4,'draft',$5,$6,$7,$8,$9)
    RETURNING *
  `, [b['project_id'],b['submittal_number'],b['title'],b['type']??null,b['discipline']??null,b['spec_section']??null,req.auth?.sub??null,b['due_date']??null,JSON.stringify(b['metadata']??{})])
  const row = result.rows[0]
  // Ava Phase 1B: emit unified action
  void createAction(tenantId, {
    title:               `Submittal ${row.submittal_number}: ${row.title}`,
    action_type:         'SUBMITTAL',
    source_module:       'submittals',
    source_id:           row.id,
    project_id:          row.project_id,
    priority:            'medium',
    assigned_to_user_id: null,
    created_by:          req.auth?.sub ?? null,
  })
  res.status(201).json({ data: row })
})

submittalsRouter.patch('/:id', requireCapability('construction.write') as never, requireRecordScope('submittal') as never, guardTransitionOwnedState('submittals') as never, async (req: Req, res: Response) => {
  const { tenantId } = req
  if (!tenantId) { res.status(400).json({ error: 'tenant_required' }); return }

  const fields = ['title','type','discipline','spec_section','submitted_by','due_date','metadata']
  const sets: string[] = []
  const vals: unknown[] = []
  let i = 1

  for (const f of fields) {
    if (Object.prototype.hasOwnProperty.call(req.body, f)) {
      sets.push(`${f} = $${i++}`)
      vals.push(f === 'metadata' ? JSON.stringify(req.body[f]) : req.body[f])
    }
  }

  // Terminal review stamps are refused upstream by guardTransitionOwnedState;
  // what reaches here is a transitional status, written like any other field.
  if (Object.prototype.hasOwnProperty.call(req.body, 'status')) {
    sets.push(`status = $${i++}`)
    vals.push(String(req.body['status']))
  }

  if (!sets.length) { res.status(422).json({ error: 'validation', message: 'No valid fields' }); return }

  vals.push(req.params['id'])
  const result = await tenantQuery(tenantId, `
    UPDATE submittals SET ${sets.join(',')}
    WHERE id = $${i} AND tenant_id = current_setting('app.current_tenant_id',true)::uuid RETURNING *
  `, vals)
  if (!result.rows[0]) { res.status(404).json({ error: 'not_found' }); return }
  res.json({ data: result.rows[0] })
})

submittalsRouter.post('/:id/review', requireCapability('construction.approve') as never, requireRecordScope('submittal') as never, async (req: Req, res: Response) => {
  const { tenantId } = req
  if (!tenantId) { res.status(400).json({ error: 'tenant_required' }); return }
  const { status, review_notes } = req.body as { status?: string; review_notes?: string }

  const validStatuses = ['approved','approved_as_noted','revise_resubmit','rejected']
  if (!status || !validStatuses.includes(status)) {
    res.status(422).json({ error: 'validation', message: `status must be one of: ${validStatuses.join(', ')}` }); return
  }

  const result = await tenantQuery(tenantId, `
    UPDATE submittals SET status=$1, review_notes=$2, reviewed_by=$3, reviewed_at=NOW()
    WHERE id=$4 AND tenant_id=current_setting('app.current_tenant_id',true)::uuid RETURNING *
  `, [status, review_notes ?? null, req.auth?.sub, req.params['id']])

  if (!result.rows[0]) { res.status(404).json({ error: 'not_found' }); return }
  slog('INFO', 'procurement', '[submittal] Stamped', { tenantId, submittalId: req.params['id'], status, by: req.auth?.sub })
  res.json({ data: result.rows[0] })
})
