/**
 * Denver Engineering — Contract Administration Routes
 *
 *   GET/POST /api/v1/projects/:projectId/{securities,claims}
 *   GET/PUT  /api/v1/projects/:projectId/delay-damages
 *   POST     /api/v1/securities/:id/release
 *   POST     /api/v1/claims/:id/{submit,settle,reject,withdraw}
 */
import { Router } from 'express'
import { requireAuth } from '../auth'
import { requireTenant } from '../middleware/tenant'
import { requireCapability } from '../authz/requireCapability'
import { requireProjectScope, requireRecordScope } from '../authz/recordScope'
import { handle } from './epcHandler'
import {
  listSecurities, createSecurity, releaseSecurity, listClaims, createClaim, submitClaim, settleClaim, rejectClaim, withdrawClaim,
  getDelayDamages, saveDelayTerms,
} from '../services/contracts/contractAdminService'

const router = Router()
router.use(requireAuth as never)
router.use(requireTenant() as never)

router.get('/projects/:projectId/securities', requireCapability('cost.view') as never, requireProjectScope() as never,
  handle(async (c) => listSecurities(c.tenantId, c.param('projectId'))))

router.post('/projects/:projectId/securities', requireCapability('cost.write') as never, requireProjectScope() as never,
  handle(async (c) => createSecurity(c.tenantId, c.param('projectId'), c.userId, c.body), 201))

router.post('/securities/:id/release', requireCapability('cost.approve') as never, requireRecordScope('project_securities') as never,
  handle(async (c) => releaseSecurity(c.tenantId, c.param('id'), c.userId)))

router.get('/projects/:projectId/claims', requireCapability('cost.view') as never, requireProjectScope() as never,
  handle(async (c) => listClaims(c.tenantId, c.param('projectId'))))

router.post('/projects/:projectId/claims', requireCapability('cost.write') as never, requireProjectScope() as never,
  handle(async (c) => createClaim(c.tenantId, c.param('projectId'), c.userId, c.body), 201))

router.post('/claims/:id/submit', requireCapability('cost.write') as never, requireRecordScope('claims') as never,
  handle(async (c) => submitClaim(c.tenantId, c.param('id'), c.body)))

router.post('/claims/:id/settle', requireCapability('cost.approve') as never, requireRecordScope('claims') as never,
  handle(async (c) => settleClaim(c.tenantId, c.param('id'), c.userId, c.body)))

router.post('/claims/:id/reject', requireCapability('cost.approve') as never, requireRecordScope('claims') as never,
  handle(async (c) => rejectClaim(c.tenantId, c.param('id'), c.userId, c.body)))

router.post('/claims/:id/withdraw', requireCapability('cost.approve') as never, requireRecordScope('claims') as never,
  handle(async (c) => withdrawClaim(c.tenantId, c.param('id'), c.userId, c.body)))

router.get('/projects/:projectId/delay-damages', requireCapability('cost.view') as never, requireProjectScope() as never,
  handle(async (c) => getDelayDamages(c.tenantId, c.param('projectId'))))

router.put('/projects/:projectId/delay-damages', requireCapability('cost.write') as never, requireProjectScope() as never,
  handle(async (c) => saveDelayTerms(c.tenantId, c.param('projectId'), c.userId, c.body)))

export { router as contractAdminRouter }
