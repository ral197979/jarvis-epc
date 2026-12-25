/**
 * Denver Engineering — HAZOP Routes
 *
 *   GET/POST /api/v1/projects/:projectId/hazop-studies
 *   GET/POST /api/v1/hazop-studies/:id/items
 *   PATCH    /api/v1/hazop-items/:id          (owner and due date)
 *   POST     /api/v1/hazop-items/:id/close
 */
import { Router } from 'express'
import { requireAuth } from '../auth'
import { requireTenant } from '../middleware/tenant'
import { requireCapability } from '../authz/requireCapability'
import { requireProjectScope, requireRecordScope } from '../authz/recordScope'
import { handle } from './epcHandler'
import {
  listStudies, createStudy, listItems, addItem, reassignItem, closeItem,
} from '../services/engineering/hazopService'

const router = Router()
router.use(requireAuth as never)
router.use(requireTenant() as never)

router.get('/projects/:projectId/hazop-studies', requireCapability('engineering.view') as never, requireProjectScope() as never,
  handle(async (c) => listStudies(c.tenantId, c.param('projectId'))))

router.post('/projects/:projectId/hazop-studies', requireCapability('engineering.write') as never, requireProjectScope() as never,
  handle(async (c) => createStudy(c.tenantId, c.param('projectId'), c.userId, c.body), 201))

router.get('/hazop-studies/:id/items', requireCapability('engineering.view') as never, requireRecordScope('hazop_studies') as never,
  handle(async (c) => listItems(c.tenantId, c.param('id'))))

router.post('/hazop-studies/:id/items', requireCapability('engineering.write') as never, requireRecordScope('hazop_studies') as never,
  handle(async (c) => addItem(c.tenantId, c.param('id'), c.userId, c.body), 201))

router.patch('/hazop-items/:id', requireCapability('engineering.write') as never, requireRecordScope('hazop_items') as never,
  handle(async (c) => reassignItem(c.tenantId, c.param('id'), c.body)))

router.post('/hazop-items/:id/close', requireCapability('engineering.approve') as never, requireRecordScope('hazop_items') as never,
  handle(async (c) => closeItem(c.tenantId, c.param('id'), c.userId, c.body)))

export { router as hazopRouter }
