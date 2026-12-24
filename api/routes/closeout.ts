/**
 * Denver Engineering — Closeout Routes
 *
 *   GET/POST /api/v1/projects/:projectId/{performance-guarantees,closeout-items,warranties}
 *   PATCH    /api/v1/performance-guarantees/:id   (record a test)
 *   PATCH    /api/v1/closeout-items/:id           (record a delivery)
 *   DELETE   /api/v1/{performance-guarantees,closeout-items,warranties}/:id   (entered by mistake)
 */
import { Router } from 'express'
import { requireAuth } from '../auth'
import { requireTenant } from '../middleware/tenant'
import { requireCapability } from '../authz/requireCapability'
import { requireProjectScope, requireRecordScope } from '../authz/recordScope'
import { handle } from './epcHandler'
import {
  listGuarantees, createGuarantee, recordTest, removeGuarantee, listCloseoutItems, createCloseoutItem, recordDelivery, removeCloseoutItem,
  listWarranties, createWarranty, removeWarranty,
} from '../services/closeout/closeoutService'

const router = Router()
router.use(requireAuth as never)
router.use(requireTenant() as never)

router.get('/projects/:projectId/performance-guarantees', requireCapability('commissioning.view') as never, requireProjectScope() as never,
  handle(async (c) => listGuarantees(c.tenantId, c.param('projectId'))))

router.post('/projects/:projectId/performance-guarantees', requireCapability('commissioning.write') as never, requireProjectScope() as never,
  handle(async (c) => createGuarantee(c.tenantId, c.param('projectId'), c.userId, c.body), 201))

router.patch('/performance-guarantees/:id', requireCapability('commissioning.write') as never, requireRecordScope('performance_guarantees') as never,
  handle(async (c) => recordTest(c.tenantId, c.param('id'), c.body)))

router.get('/projects/:projectId/closeout-items', requireCapability('commissioning.view') as never, requireProjectScope() as never,
  handle(async (c) => listCloseoutItems(c.tenantId, c.param('projectId'))))

router.post('/projects/:projectId/closeout-items', requireCapability('commissioning.write') as never, requireProjectScope() as never,
  handle(async (c) => createCloseoutItem(c.tenantId, c.param('projectId'), c.userId, c.body), 201))

router.patch('/closeout-items/:id', requireCapability('commissioning.write') as never, requireRecordScope('closeout_items') as never,
  handle(async (c) => recordDelivery(c.tenantId, c.param('id'), c.body)))

router.get('/projects/:projectId/warranties', requireCapability('commissioning.view') as never, requireProjectScope() as never,
  handle(async (c) => listWarranties(c.tenantId, c.param('projectId'))))

router.post('/projects/:projectId/warranties', requireCapability('commissioning.write') as never, requireProjectScope() as never,
  handle(async (c) => createWarranty(c.tenantId, c.param('projectId'), c.userId, c.body), 201))

router.delete('/performance-guarantees/:id', requireCapability('commissioning.write') as never, requireRecordScope('performance_guarantees') as never,
  handle(async (c) => removeGuarantee(c.tenantId, c.param('id'), c.userId)))

router.delete('/closeout-items/:id', requireCapability('commissioning.write') as never, requireRecordScope('closeout_items') as never,
  handle(async (c) => removeCloseoutItem(c.tenantId, c.param('id'), c.userId)))

router.delete('/warranties/:id', requireCapability('commissioning.write') as never, requireRecordScope('warranties') as never,
  handle(async (c) => removeWarranty(c.tenantId, c.param('id'), c.userId)))

export { router as closeoutRouter }
