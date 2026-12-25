/**
 * Denver Engineering — Subcontracts API Routes (v10.8.0)
 *
 * Bid Packages:
 *   POST   /api/v1/projects/:projectId/bid-packages            — create
 *   GET    /api/v1/projects/:projectId/bid-packages            — list
 *   GET    /api/v1/projects/:projectId/bid-packages/summary    — summary stats
 *   GET    /api/v1/bid-packages/:id                            — detail
 *   PATCH  /api/v1/bid-packages/:id                            — correct it while draft or issued
 *   POST   /api/v1/bid-packages/:id/issue                      — draft → issued
 *   POST   /api/v1/bid-packages/:id/close                      — issued → closed
 *   POST   /api/v1/bid-packages/:id/cancel                     — → cancelled
 *
 * Bid Submissions:
 *   GET    /api/v1/bid-packages/:id/submissions                — list
 *   POST   /api/v1/bid-packages/:id/submissions                — submit a bid
 *   GET    /api/v1/bid-packages/:id/evaluation                 — bids leveled side by side
 *   PATCH  /api/v1/bid-submissions/:id/evaluation              — compliance, score, ranking
 *   POST   /api/v1/bid-submissions/:id/leveling                — add a price adjustment
 *   DELETE /api/v1/bid-submissions/:id/leveling/:itemId        — remove one
 *   POST   /api/v1/bid-submissions/:id/offers                  — best-and-final offer
 *   POST   /api/v1/bid-submissions/:id/withdraw                — bidder withdraws
 *   POST   /api/v1/bid-submissions/:id/award                   — award → subcontract or purchase order
 *   POST   /api/v1/bid-packages/:id/rescind-award              — awarded → closed
 *
 * Subcontracts:
 *   POST   /api/v1/projects/:projectId/subcontracts            — create directly
 *   GET    /api/v1/projects/:projectId/subcontracts            — list
 *   GET    /api/v1/subcontracts/:id                            — detail
 *   PATCH  /api/v1/subcontracts/:id/status                     — update status
 *
 * Invoices:
 *   POST   /api/v1/subcontracts/:id/invoices                   — create invoice
 *   GET    /api/v1/subcontracts/:id/invoices                   — list invoices
 *   POST   /api/v1/sc-invoices/:id/submit                      — draft → submitted
 *   POST   /api/v1/sc-invoices/:id/approve                     — submitted → approved
 *   POST   /api/v1/sc-invoices/:id/reject                      — submitted → rejected
 */
import { Router, Request, Response } from 'express'
import { requireAuth, type AuthenticatedRequest } from '../auth'
import { requireTenant, type TenantRequest }       from '../middleware/tenant'
import { requireCapability } from '../authz/requireCapability'
import { requireProjectScope, requireRecordScope } from '../authz/recordScope'
import {
  createBidPackage, listBidPackages, getBidPackage, updateBidPackage,
  issueBidPackage, closeBidPackage, cancelBidPackage,
  listBidSubmissions,
  createSubcontract, listSubcontracts, getSubcontract, updateSubcontractStatus,
  createInvoice, listInvoices, submitInvoice, reviewInvoice,
  getSubcontractSummary,
  type ScStatus,
} from '../services/procurement/subcontractService'
import {
  enterBid, getEvaluation, evaluateBid, addLeveling, removeLeveling, addOffer, withdrawBid, awardBid, rescindAward,
} from '../services/procurement/bidEvaluationService'
import { Body, RuleError } from '../services/epc/common'
import { handle } from './epcHandler'

type R = Request & AuthenticatedRequest & TenantRequest
const p = (req: Request, key: string) => {
  const v = (req.params as Record<string, string | string[]>)[key]
  return Array.isArray(v) ? v[0] : (v ?? '')
}
const q = (req: Request, key: string) => {
  const v = (req.query as Record<string, string | string[]>)[key]
  return Array.isArray(v) ? v[0] : v
}

export const subcontractsRouter = Router()
subcontractsRouter.use(requireAuth    as never)
subcontractsRouter.use(requireTenant() as never)

// ─── Bid packages ─────────────────────────────────────────────────────────────

subcontractsRouter.post('/projects/:projectId/bid-packages', requireCapability('procurement.write') as never, requireProjectScope() as never, async (req: Request, res: Response) => {
  const r = req as R
  const b = new Body(req.body)
  if (!b.has('title') || !req.body.title) { res.status(400).json({ error: 'title is required' }); return }
  try {
    const pkg = await createBidPackage(r.tenantId!, p(req, 'projectId'), r.auth?.sub ?? null, b)
    res.status(201).json({ bidPackage: pkg })
  } catch (e) {
    if (e instanceof RuleError) { res.status(e.status).json({ error: e.status === 404 ? 'not_found' : 'validation', message: e.message }); return }
    res.status(500).json({ error: 'Failed to create bid package' })
  }
})

subcontractsRouter.patch('/bid-packages/:id', requireCapability('procurement.write') as never, requireRecordScope('bid_packages') as never,
  handle(async (c) => updateBidPackage(c.tenantId, c.param('id'), c.body)))

subcontractsRouter.get('/projects/:projectId/bid-packages', requireCapability('procurement.view') as never, requireProjectScope() as never, async (req: Request, res: Response) => {
  const r = req as R
  try {
    const packages = await listBidPackages(r.tenantId!, p(req, 'projectId'), q(req, 'status') as never)
    res.json({ bidPackages: packages })
  } catch (e) { res.status(500).json({ error: 'Failed to list bid packages' }) }
})

subcontractsRouter.get('/projects/:projectId/bid-packages/summary', requireCapability('procurement.view') as never, requireProjectScope() as never, async (req: Request, res: Response) => {
  const r = req as R
  try {
    const summary = await getSubcontractSummary(r.tenantId!, p(req, 'projectId'))
    res.json({ summary })
  } catch (e) { res.status(500).json({ error: 'Failed to get summary' }) }
})

subcontractsRouter.get('/bid-packages/:id', requireCapability('procurement.view') as never, requireRecordScope('bid_packages') as never, async (req: Request, res: Response) => {
  const r = req as R
  try {
    const pkg = await getBidPackage(r.tenantId!, p(req, 'id'))
    if (!pkg) { res.status(404).json({ error: 'Bid package not found' }); return }
    res.json({ bidPackage: pkg })
  } catch (e) { res.status(500).json({ error: 'Failed to get bid package' }) }
})

subcontractsRouter.post('/bid-packages/:id/issue', requireCapability('procurement.approve') as never, requireRecordScope('bid_packages') as never, async (req: Request, res: Response) => {
  const r = req as R
  try {
    const pkg = await issueBidPackage(r.tenantId!, p(req, 'id'))
    if (!pkg) { res.status(404).json({ error: 'Bid package not found or not in draft status' }); return }
    res.json({ bidPackage: pkg })
  } catch (e) { res.status(500).json({ error: 'Failed to issue bid package' }) }
})

subcontractsRouter.post('/bid-packages/:id/close', requireCapability('procurement.approve') as never, requireRecordScope('bid_packages') as never, async (req: Request, res: Response) => {
  const r = req as R
  try {
    const pkg = await closeBidPackage(r.tenantId!, p(req, 'id'))
    if (!pkg) { res.status(404).json({ error: 'Bid package not found or not in issued status' }); return }
    res.json({ bidPackage: pkg })
  } catch (e) { res.status(500).json({ error: 'Failed to close bid package' }) }
})

subcontractsRouter.post('/bid-packages/:id/cancel', requireCapability('procurement.approve') as never, requireRecordScope('bid_packages') as never, async (req: Request, res: Response) => {
  const r = req as R
  try {
    const pkg = await cancelBidPackage(r.tenantId!, p(req, 'id'))
    if (!pkg) { res.status(404).json({ error: 'Bid package not found or cannot be cancelled' }); return }
    res.json({ bidPackage: pkg })
  } catch (e) { res.status(500).json({ error: 'Failed to cancel bid package' }) }
})

// ─── Bid submissions ──────────────────────────────────────────────────────────

subcontractsRouter.get('/bid-packages/:id/submissions', requireCapability('procurement.view') as never, requireRecordScope('bid_packages') as never, async (req: Request, res: Response) => {
  const r = req as R
  try {
    const submissions = await listBidSubmissions(r.tenantId!, p(req, 'id'))
    res.json({ submissions })
  } catch (e) { res.status(500).json({ error: 'Failed to list bid submissions' }) }
})

subcontractsRouter.post('/bid-packages/:id/submissions', requireCapability('procurement.write') as never, requireRecordScope('bid_packages') as never,
  handle(async (c) => enterBid(c.tenantId, c.param('id'), c.userId, c.body), 201))

subcontractsRouter.get('/bid-packages/:id/evaluation', requireCapability('procurement.view') as never, requireRecordScope('bid_packages') as never,
  handle(async (c) => getEvaluation(c.tenantId, c.param('id'))))

subcontractsRouter.patch('/bid-submissions/:id/evaluation', requireCapability('procurement.write') as never, requireRecordScope('bid_submissions') as never,
  handle(async (c) => evaluateBid(c.tenantId, c.param('id'), c.body)))

subcontractsRouter.post('/bid-submissions/:id/leveling', requireCapability('procurement.write') as never, requireRecordScope('bid_submissions') as never,
  handle(async (c) => addLeveling(c.tenantId, c.param('id'), c.userId, c.body), 201))

subcontractsRouter.delete('/bid-submissions/:id/leveling/:itemId', requireCapability('procurement.write') as never, requireRecordScope('bid_submissions') as never,
  handle(async (c) => removeLeveling(c.tenantId, c.param('id'), c.param('itemId'), c.userId)))

subcontractsRouter.post('/bid-submissions/:id/offers', requireCapability('procurement.write') as never, requireRecordScope('bid_submissions') as never,
  handle(async (c) => addOffer(c.tenantId, c.param('id'), c.userId, c.body), 201))

subcontractsRouter.post('/bid-submissions/:id/withdraw', requireCapability('procurement.write') as never, requireRecordScope('bid_submissions') as never,
  handle(async (c) => withdrawBid(c.tenantId, c.param('id'), c.body)))

subcontractsRouter.post('/bid-submissions/:id/award', requireCapability('procurement.approve') as never, requireRecordScope('bid_submissions') as never,
  handle(async (c) => awardBid(c.tenantId, c.param('id'), c.userId, c.body), 201))

subcontractsRouter.post('/bid-packages/:id/rescind-award', requireCapability('procurement.approve') as never, requireRecordScope('bid_packages') as never,
  handle(async (c) => rescindAward(c.tenantId, c.param('id'), c.userId, c.body)))

// ─── Subcontracts ─────────────────────────────────────────────────────────────

subcontractsRouter.post('/projects/:projectId/subcontracts', requireCapability('procurement.write') as never, requireProjectScope() as never, async (req: Request, res: Response) => {
  const r = req as R
  const { vendorId, title, scope, contractValue, retentionPct, startDate, endDate } = req.body as Record<string, never>
  if (!vendorId || !title || contractValue == null) {
    res.status(400).json({ error: 'vendorId, title, and contractValue are required' }); return
  }
  try {
    const sc = await createSubcontract(r.tenantId!, {
      vendorId, title, scope, contractValue, retentionPct, startDate, endDate,
      projectId: p(req, 'projectId'), createdBy: r.auth?.sub,
    })
    res.status(201).json({ subcontract: sc })
  } catch (e) {
    if (e instanceof RuleError) { res.status(e.status).json({ error: e.message }); return }
    res.status(500).json({ error: 'Failed to create subcontract' })
  }
})

subcontractsRouter.get('/projects/:projectId/subcontracts', requireCapability('procurement.view') as never, requireProjectScope() as never, async (req: Request, res: Response) => {
  const r = req as R
  try {
    const subcontracts = await listSubcontracts(r.tenantId!, p(req, 'projectId'), q(req, 'status') as never)
    res.json({ subcontracts })
  } catch (e) { res.status(500).json({ error: 'Failed to list subcontracts' }) }
})

subcontractsRouter.get('/subcontracts/:id', requireCapability('procurement.view') as never, requireRecordScope('subcontracts') as never, async (req: Request, res: Response) => {
  const r = req as R
  try {
    const sc = await getSubcontract(r.tenantId!, p(req, 'id'))
    if (!sc) { res.status(404).json({ error: 'Subcontract not found' }); return }
    res.json({ subcontract: sc })
  } catch (e) { res.status(500).json({ error: 'Failed to get subcontract' }) }
})

subcontractsRouter.patch('/subcontracts/:id/status', requireCapability('procurement.approve') as never, requireRecordScope('subcontracts') as never, async (req: Request, res: Response) => {
  const r = req as R
  const { status } = req.body as { status?: ScStatus }
  if (!status) { res.status(400).json({ error: 'status is required' }); return }
  try {
    const sc = await updateSubcontractStatus(r.tenantId!, p(req, 'id'), status)
    // The record guard has already found it, so the only reason left is that it was terminated.
    if (!sc) { res.status(409).json({ error: 'conflict', message: 'A terminated subcontract cannot be reopened. Award the package again instead.' }); return }
    res.json({ subcontract: sc })
  } catch (e) { res.status(500).json({ error: 'Failed to update status' }) }
})

// ─── Invoices ─────────────────────────────────────────────────────────────────

subcontractsRouter.post('/subcontracts/:id/invoices', requireCapability('procurement.write') as never, requireRecordScope('subcontracts') as never, async (req: Request, res: Response) => {
  const r = req as R
  const { periodStart, periodEnd, grossAmount, retentionPct } = req.body as Record<string, never>
  if (!periodStart || !periodEnd || grossAmount == null) {
    res.status(400).json({ error: 'periodStart, periodEnd, and grossAmount are required' }); return
  }
  try {
    const inv = await createInvoice(r.tenantId!, { periodStart, periodEnd, grossAmount, retentionPct, subcontractId: p(req, 'id') })
    res.status(201).json({ invoice: inv })
  } catch (e) { res.status(500).json({ error: 'Failed to create invoice' }) }
})

subcontractsRouter.get('/subcontracts/:id/invoices', requireCapability('cost.view') as never, requireRecordScope('subcontracts') as never, async (req: Request, res: Response) => {
  const r = req as R
  try {
    const invoices = await listInvoices(r.tenantId!, p(req, 'id'))
    res.json({ invoices })
  } catch (e) { res.status(500).json({ error: 'Failed to list invoices' }) }
})

subcontractsRouter.post('/sc-invoices/:id/submit', requireCapability('procurement.write') as never, requireRecordScope('subcontract_invoices') as never, async (req: Request, res: Response) => {
  const r = req as R
  try {
    const inv = await submitInvoice(r.tenantId!, p(req, 'id'))
    if (!inv) { res.status(404).json({ error: 'Invoice not found or not in draft status' }); return }
    res.json({ invoice: inv })
  } catch (e) { res.status(500).json({ error: 'Failed to submit invoice' }) }
})

subcontractsRouter.post('/sc-invoices/:id/approve', requireCapability('procurement.approve') as never, requireRecordScope('subcontract_invoices') as never, async (req: Request, res: Response) => {
  const r = req as R
  const { reviewNotes } = req.body as { reviewNotes?: string }
  try {
    const inv = await reviewInvoice(r.tenantId!, p(req, 'id'), true, r.auth?.sub ?? 'unknown', reviewNotes)
    if (!inv) { res.status(404).json({ error: 'Invoice not found or not in submitted status' }); return }
    res.json({ invoice: inv })
  } catch (e) { res.status(500).json({ error: 'Failed to approve invoice' }) }
})

subcontractsRouter.post('/sc-invoices/:id/reject', requireCapability('procurement.approve') as never, requireRecordScope('subcontract_invoices') as never, async (req: Request, res: Response) => {
  const r = req as R
  const { reviewNotes } = req.body as { reviewNotes?: string }
  try {
    const inv = await reviewInvoice(r.tenantId!, p(req, 'id'), false, r.auth?.sub ?? 'unknown', reviewNotes)
    if (!inv) { res.status(404).json({ error: 'Invoice not found or not in submitted status' }); return }
    res.json({ invoice: inv })
  } catch (e) { res.status(500).json({ error: 'Failed to reject invoice' }) }
})
