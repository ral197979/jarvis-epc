/**
 * Denver Engineering — Proposals API Routes (v10.12.0)
 *
 * GET    /api/v1/proposals/summary
 * POST   /api/v1/proposals
 * GET    /api/v1/proposals
 * GET    /api/v1/proposals/:id
 * PATCH  /api/v1/proposals/:id
 * POST   /api/v1/proposals/:id/submit
 * GET    /api/v1/proposals/:id/bid                    — stage, review, offers, log, linked project
 * PATCH  /api/v1/proposals/:id/bid                    — estimate, margin, contingency, risks, bid bond
 * POST   /api/v1/proposals/:id/stage
 * POST   /api/v1/proposals/:id/log
 * POST   /api/v1/proposals/:id/log/:entryId/answer
 * POST   /api/v1/proposals/:id/request-review
 * POST   /api/v1/proposals/:id/review                 — approve or reject the price internally
 * POST   /api/v1/proposals/:id/offers                 — best-and-final offer
 * POST   /api/v1/proposals/:id/award                  — won → project, budget and memberships
 * POST   /api/v1/proposals/:id/notice-to-proceed
 * POST   /api/v1/proposals/:id/lost
 * POST   /api/v1/proposals/:id/no-bid
 * GET    /api/v1/proposals/:id/items
 * POST   /api/v1/proposals/:id/items
 * PATCH  /api/v1/proposals/:id/items/:itemId
 * DELETE /api/v1/proposals/:id/items/:itemId
 */
import { Router, Request, Response } from 'express'
import { requireAuth, type AuthenticatedRequest } from '../auth'
import { requireTenant, type TenantRequest }       from '../middleware/tenant'
import { requireCapability, requireAllCapabilities } from '../authz/requireCapability'
import {
  createProposal, listProposals, getProposal, updateProposal,
  markLost, markNoBid, getPipelineSummary,
  listProposalItems, addProposalItem, updateProposalItem, deleteProposalItem,
  type ProposalStatus,
} from '../services/proposals/proposalService'
import {
  getBid, updateBid, moveStage, addLogEntry, answerLogEntry, requestReview, decideReview, submitBid, addOffer, awardProposal, noticeToProceed,
} from '../services/proposals/bidLifecycleService'
import { RuleError } from '../services/epc/common'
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

/** A business rule's own message reaches the user; anything else is a plain 500. */
const fail = (res: Response, e: unknown, fallback: string): void => {
  if (e instanceof RuleError) res.status(e.status).json({ error: e.message, message: e.message })
  else res.status(500).json({ error: fallback })
}

export const proposalsRouter = Router()
proposalsRouter.use(requireAuth     as never)
proposalsRouter.use(requireTenant() as never)

// ─── Summary ──────────────────────────────────────────────────────────────────

proposalsRouter.get('/proposals/summary', requireCapability('crm.view') as never, async (req: Request, res: Response) => {
  const r = req as R
  try {
    const summary = await getPipelineSummary(r.tenantId!)
    res.json({ summary })
  } catch (e) { res.status(500).json({ error: 'Failed to load pipeline summary' }) }
})

// ─── Collection ───────────────────────────────────────────────────────────────

proposalsRouter.post('/proposals', requireCapability('crm.write') as never, async (req: Request, res: Response) => {
  const r = req as R
  const { title, clientName, clientContact, bidDueDate, estimatedValue, probabilityPct, notes } = req.body as Record<string, never>
  if (!title || !clientName) { res.status(400).json({ error: 'title and clientName are required' }); return }
  try {
    const proposal = await createProposal(r.tenantId!, { title, clientName, clientContact, bidDueDate, estimatedValue, probabilityPct, notes, createdBy: r.auth?.sub })
    res.status(201).json({ proposal })
  } catch (e) { res.status(500).json({ error: 'Failed to create proposal' }) }
})

proposalsRouter.get('/proposals', requireCapability('crm.view') as never, async (req: Request, res: Response) => {
  const r = req as R
  try {
    const proposals = await listProposals(r.tenantId!, {
      status: q(req, 'status') as ProposalStatus | undefined,
      limit:  q(req, 'limit')  ? Number(q(req, 'limit')) : undefined,
    })
    res.json({ proposals })
  } catch (e) { res.status(500).json({ error: 'Failed to list proposals' }) }
})

// ─── Single proposal ──────────────────────────────────────────────────────────

proposalsRouter.get('/proposals/:id', requireCapability('crm.view') as never, async (req: Request, res: Response) => {
  const r = req as R
  try {
    const proposal = await getProposal(r.tenantId!, p(req, 'id'))
    if (!proposal) { res.status(404).json({ error: 'Proposal not found' }); return }
    res.json({ proposal })
  } catch (e) { res.status(500).json({ error: 'Failed to get proposal' }) }
})

proposalsRouter.patch('/proposals/:id', requireCapability('crm.write') as never, async (req: Request, res: Response) => {
  const r = req as R
  try {
    const proposal = await updateProposal(r.tenantId!, p(req, 'id'), req.body)
    if (!proposal) { res.status(404).json({ error: 'Proposal not found or not editable' }); return }
    res.json({ proposal })
  } catch (e) { fail(res, e, 'Failed to update proposal') }
})

// ─── Status transitions ───────────────────────────────────────────────────────

proposalsRouter.post('/proposals/:id/submit', requireCapability('crm.write') as never,
  handle(async (c) => submitBid(c.tenantId, c.param('id'), c.userId)))

// Winning a bid creates the project, its budget and its memberships, so it needs the authority for all of them.
proposalsRouter.post('/proposals/:id/award', requireAllCapabilities('crm.approve', 'project.write', 'cost.write', 'project.members.manage') as never,
  handle(async (c) => awardProposal(c.tenantId, c.param('id'), c.userId, c.body), 201))

proposalsRouter.post('/proposals/:id/notice-to-proceed', requireAllCapabilities('crm.approve', 'project.write') as never,
  handle(async (c) => noticeToProceed(c.tenantId, c.param('id'), c.body)))

proposalsRouter.post('/proposals/:id/lost', requireCapability('crm.approve') as never, async (req: Request, res: Response) => {
  const r = req as R
  try {
    const proposal = await markLost(r.tenantId!, p(req, 'id'))
    if (!proposal) { res.status(404).json({ error: 'Proposal not found' }); return }
    res.json({ proposal })
  } catch (e) { res.status(500).json({ error: 'Failed to mark proposal lost' }) }
})

proposalsRouter.post('/proposals/:id/no-bid', requireCapability('crm.approve') as never, async (req: Request, res: Response) => {
  const r = req as R
  try {
    const proposal = await markNoBid(r.tenantId!, p(req, 'id'))
    if (!proposal) { res.status(404).json({ error: 'Proposal not found' }); return }
    res.json({ proposal })
  } catch (e) { res.status(500).json({ error: 'Failed to mark proposal no-bid' }) }
})

// ─── Bid lifecycle ───────────────────────────────────────────────────────────

proposalsRouter.get('/proposals/:id/bid', requireCapability('crm.view') as never,
  handle(async (c) => getBid(c.tenantId, c.param('id'))))

proposalsRouter.patch('/proposals/:id/bid', requireCapability('crm.write') as never,
  handle(async (c) => updateBid(c.tenantId, c.param('id'), c.body)))

proposalsRouter.post('/proposals/:id/stage', requireCapability('crm.write') as never,
  handle(async (c) => moveStage(c.tenantId, c.param('id'), c.body)))

proposalsRouter.post('/proposals/:id/log', requireCapability('crm.write') as never,
  handle(async (c) => addLogEntry(c.tenantId, c.param('id'), c.userId, c.body), 201))

proposalsRouter.post('/proposals/:id/log/:entryId/answer', requireCapability('crm.write') as never,
  handle(async (c) => answerLogEntry(c.tenantId, c.param('id'), c.param('entryId'), c.body)))

proposalsRouter.post('/proposals/:id/request-review', requireCapability('crm.write') as never,
  handle(async (c) => requestReview(c.tenantId, c.param('id'))))

proposalsRouter.post('/proposals/:id/review', requireCapability('crm.approve') as never,
  handle(async (c) => decideReview(c.tenantId, c.param('id'), c.userId, c.body)))

proposalsRouter.post('/proposals/:id/offers', requireCapability('crm.write') as never,
  handle(async (c) => addOffer(c.tenantId, c.param('id'), c.userId, c.body), 201))

// ─── Items ────────────────────────────────────────────────────────────────────

proposalsRouter.get('/proposals/:id/items', requireCapability('crm.view') as never, async (req: Request, res: Response) => {
  const r = req as R
  try {
    const items = await listProposalItems(r.tenantId!, p(req, 'id'))
    res.json({ items })
  } catch (e) { res.status(500).json({ error: 'Failed to list proposal items' }) }
})

proposalsRouter.post('/proposals/:id/items', requireCapability('crm.write') as never, async (req: Request, res: Response) => {
  const r = req as R
  const { description, unitCost } = req.body as Record<string, unknown>
  if (!description || unitCost === undefined) { res.status(400).json({ error: 'description and unitCost are required' }); return }
  try {
    const item = await addProposalItem(r.tenantId!, p(req, 'id'), req.body)
    res.status(201).json({ item })
  } catch (e) { fail(res, e, 'Failed to add proposal item') }
})

proposalsRouter.patch('/proposals/:id/items/:itemId', requireCapability('crm.write') as never, async (req: Request, res: Response) => {
  const r = req as R
  try {
    const item = await updateProposalItem(r.tenantId!, p(req, 'itemId'), req.body, p(req, 'id'))
    if (!item) { res.status(404).json({ error: 'Item not found' }); return }
    res.json({ item })
  } catch (e) { fail(res, e, 'Failed to update proposal item') }
})

proposalsRouter.delete('/proposals/:id/items/:itemId', requireCapability('crm.write') as never, async (req: Request, res: Response) => {
  const r = req as R
  try {
    const removed = await deleteProposalItem(r.tenantId!, p(req, 'itemId'), p(req, 'id'))
    if (!removed) { res.status(404).json({ error: 'Item not found' }); return }
    res.status(204).end()
  } catch (e) { fail(res, e, 'Failed to delete proposal item') }
})
