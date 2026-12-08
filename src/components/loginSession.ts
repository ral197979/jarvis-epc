/**
 * Read the signed-in session out of the JSON body of POST /api/v1/auth/login.
 *
 * Pure, and deliberately free of React, so the contract test can run the real server
 * `handleLogin` and feed its actual response through this exact function.
 *
 * ADR-014: `role` is the subject of every client authorization decision, so only a value
 * the registry recognises is returned. Anything else is `undefined`, which fails closed.
 */
import { isUserRole, type UserRole } from '../config/capabilities'

export interface LoginSession {
  userId?:   string
  tenantId?: string
  role?:     UserRole
  /** Display name for the welcome toast, when the server provides one. */
  name?:     string
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined)

/**
 * The server (`handleLogin`, api/auth.ts) answers `{ data: { userId, tenantId, role, email } }`
 * and sends the tokens only as httpOnly cookies. Until UI-2 this screen read `data.user.*`,
 * which the server has never sent, so every signed-in user had no role.
 */
export function sessionFromLoginResponse(body: unknown): LoginSession {
  const data = (body as { data?: Record<string, unknown> | null } | null | undefined)?.data ?? undefined
  const role = data?.role
  return {
    userId:   str(data?.userId),
    tenantId: str(data?.tenantId),
    role:     isUserRole(role) ? role : undefined,
    // The server sends no display name; the email is what identifies the user.
    name:     str(data?.email),
  }
}
