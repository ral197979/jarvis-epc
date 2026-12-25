/**
 * Denver Engineering — response wrapper for the EPC lifecycle routes.
 *
 * Success is `{ data }`. A RuleError carries its own status and a message meant
 * for the user; a constraint violation becomes a 409/422 instead of a 500, and
 * anything else is logged and reported without leaking its text.
 */
import type { Request, RequestHandler } from 'express'
import type { AuthenticatedRequest } from '../auth'
import type { TenantRequest } from '../middleware/tenant'
import { slog } from '../../src/modules/observability/index'
import { Body, RuleError } from '../services/epc/common'

export interface EpcContext {
  tenantId: string
  userId:   string
  body:     Body
  raw:      Record<string, unknown>
  param:    (key: string) => string
  query:    (key: string) => string | undefined
}

const CONSTRAINT: Record<string, [number, string]> = {
  '23505': [409, 'That already exists.'],
  '23503': [422, 'A linked record does not exist.'],
  '23514': [422, 'A value is outside what is allowed.'],
  '23502': [422, 'A required value is missing.'],
  '22P02': [422, 'A value is not in the expected format.'],
  '22001': [422, 'A value is too long.'],
  '22003': [422, 'A number is too large.'],
  '22007': [422, 'A date is not valid.'],
  '22008': [422, 'A date is not valid.'],
}

const first = (v: unknown): string | undefined => {
  const x = Array.isArray(v) ? v[0] : v
  return typeof x === 'string' ? x : undefined
}

export function handle(fn: (c: EpcContext) => Promise<unknown>, successStatus = 200): RequestHandler {
  return async (req, res) => {
    const r = req as Request & AuthenticatedRequest & TenantRequest
    const userId = r.auth?.sub
    if (!r.tenantId || !userId) { res.status(401).json({ error: 'unauthenticated' }); return }
    try {
      const data = await fn({
        tenantId: r.tenantId, userId, body: new Body(req.body),
        raw: (req.body ?? {}) as Record<string, unknown>,
        param: key => first((req.params as Record<string, unknown>)[key]) ?? '',
        query: key => first((req.query as Record<string, unknown>)[key]),
      })
      res.status(successStatus).json({ data })
    } catch (e) {
      if (e instanceof RuleError) {
        res.status(e.status).json({ error: e.status === 404 ? 'not_found' : e.status === 409 ? 'conflict' : 'validation', message: e.message })
        return
      }
      const known = CONSTRAINT[(e as { code?: string }).code ?? '']
      if (known) { res.status(known[0]).json({ error: known[0] === 409 ? 'conflict' : 'validation', message: known[1] }); return }
      slog('ERROR', 'epc', '[epc] Request failed', { method: req.method, path: req.route?.path, message: (e as Error).message })
      res.status(500).json({ error: 'internal', message: 'Something went wrong. Nothing was saved.' })
    }
  }
}
