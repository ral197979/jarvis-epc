/**
 * Denver Engineering — Audit Log Middleware
 *
 * Logs every successful write to the audit_log table and emits the matching
 * webhook event. Mounted once in api/server.ts, ahead of every router.
 */

import type { Request, Response, NextFunction } from 'express'
import type { AuthenticatedRequest } from '../auth'
import type { TenantRequest } from './tenant'
import { tenantQuery } from '../db/pool'
import { emitEvent } from '../services/webhookDispatch'
import { isUuid } from '../services/registry/objectRegistry'

const AUDIT_METHODS = new Set(['POST','PATCH','PUT','DELETE'])
const AUDIT_SKIP    = new Set(['/api/v1/auth/refresh', '/api/v1/auth/logout'])

/** The id of the record a response returns: `{ id }`, or `{ data: { id } }` under any key. */
function returnedId(body: unknown): string | undefined {
  if (!body || typeof body !== 'object') return undefined
  const ids = [body, ...Object.values(body)].map(v => (v as { id?: unknown } | null)?.id)
  return ids.find((id): id is string => typeof id === 'string' && isUuid(id))
}

/**
 * Which record a write changed, and how. The first rule that fits wins:
 *
 *  1. It created one: a POST answered 201 with a new id. The record is named by
 *     the last word of the path.
 *       POST /projects/:id/claims        → claims.create, the new claim's id
 *  2. It acted on one: the last id in the path, named by the word before it.
 *       POST /purchase-orders/:id/issue  → purchase-orders.update, that order's id
 *  3. Neither: the first word of the path, with no id.
 *       POST /ops/freeze                 → ops.create, no id
 *
 * For 2 and 3, `operation` keeps the rest of the path ('issue', 'freeze'), so
 * an approval can still be told from a rejection.
 */
function auditTarget(method: string, path: string, status: number, body: unknown) {
  const parts  = path.replace(/^\/api\/v1\//, '/').split('/').filter(Boolean)
  const idAt   = parts.map(isUuid).lastIndexOf(true)
  const pathId = parts[idAt]
  const newId  = method === 'POST' && status === 201 && idAt < parts.length - 1 ? returnedId(body) : undefined

  if (newId && newId !== pathId) return { action: 'create', resource: parts[parts.length - 1]!, resourceId: newId, operation: '' }
  const action = method === 'DELETE' ? 'delete' : method === 'POST' && !pathId ? 'create' : 'update'
  if (pathId && idAt > 0) return { action, resource: parts[idAt - 1]!, resourceId: pathId, operation: parts.slice(idAt + 1).join('/') }
  return { action, resource: parts[0] ?? 'unknown', resourceId: undefined, operation: parts.slice(1).join('/') }
}

export function auditLog(req: Request, _res: Response, next: NextFunction): void {
  if (!AUDIT_METHODS.has(req.method) || AUDIT_SKIP.has(req.path)) { next(); return }
  // Read now: once a mounted router is running, req.path has lost its prefix.
  const path = req.originalUrl.split('?')[0]!.toLowerCase()
  // We use res.on('finish') to capture the outcome
  const origJson = _res.json.bind(_res)
  _res.json = function(body) {
    // Fire-and-forget audit entry after response
    if (_res.statusCode < 400) {
      const authReq = req as AuthenticatedRequest & TenantRequest
      const tenantId = authReq.tenantId
      const userId   = authReq.auth?.sub
      if (tenantId && userId) {
        const target = auditTarget(req.method, path, _res.statusCode, body)
        const { resource, resourceId, operation } = target
        const action = path === '/api/v1/auth/login' ? 'login' : target.action

        // v4.30.0: capture request body as new_data for create/update (redact sensitive keys)
        const SENSITIVE = new Set(['password','token','refresh_token','secret','api_key','authorization','clientsecret','client_secret','clientid','client_id'])
        const redact = (v: unknown): unknown => {
          if (!v || typeof v !== 'object') return v
          if (Array.isArray(v)) return v.map(redact)
          const out: Record<string, unknown> = {}
          for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
            out[k] = SENSITIVE.has(k.toLowerCase()) ? '[redacted]' : redact(val)
          }
          return out
        }
        const details = operation ? { ...req.body, _operation: operation } : req.body
        const newData = (action === 'create' || action === 'update') && details && Object.keys(details).length
          ? JSON.stringify(redact(details))
          : null

        tenantQuery(tenantId, `
          INSERT INTO audit_log (tenant_id,user_id,action,resource,resource_id,new_data,ip_address,user_agent,request_id)
          VALUES (current_setting('app.current_tenant_id',true)::uuid,$1,$2,$3,$4,$5::jsonb,$6,$7,$8)
        `, [userId, action, resource, resourceId ?? null,
           newData,
           req.ip ?? null,
           req.headers['user-agent'] ?? null,
           (req as Request & { requestId?: string }).requestId ?? null,
        ]).catch(() => {})  // never block the response

        // v4.31.0: every successful mutation also emits a webhook event.
        // Subscribers filter by `{resource}.{action}` (e.g. 'projects.create').
        // Payload intentionally omits `newData` — webhooks go to external URLs,
        // so we send only the resource identity and let subscribers re-fetch
        // via the API if they need details. Fire-and-forget; errors logged.
        emitEvent(tenantId, `${resource}.${action}`, {
          resourceId: resourceId ?? null,
          userId,
          requestId: (req as Request & { requestId?: string }).requestId ?? null,
        })
      }
    }
    return origJson(body)
  }
  next()
}
