/**
 * Contract: what the web client reads from POST /api/v1/auth/login is what the server sends.
 *
 * UI-2. Since the initial import, `handleLogin` has answered `{ data: { userId, tenantId, role,
 * email } }` while the multi-tenant login screen read `data.user.role / .id / .tenant_id`. The role
 * therefore resolved to `undefined`, and every capability-gated view answered "403 — your role
 * (unknown)" for every user, the tenant owner included, although the API authorised them. Found
 * live by the EPC-PROOF-001 integration proof (2026-12-08). Nothing tested the shape on either side.
 *
 * This runs the REAL handler (database mocked, bcrypt real) and feeds its actual JSON body to the
 * exact function the login screen uses, so drift on either side fails here.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import bcrypt from 'bcrypt'
import { randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const mockQuery = vi.fn()
vi.mock('../db/pool', () => ({
  query: (...a: unknown[]) => mockQuery(...a),
  pool: { connect: vi.fn() },
}))

import { handleLogin } from '../auth'
import { sessionFromLoginResponse } from '../../src/components/loginSession'
import { USER_ROLES } from '../../src/config/capabilities'

// The server's role vocabulary, read from the migration that defines it (no later migration alters it).
const SERVER_ROLES = (() => {
  const sql = readFileSync(path.join(__dirname, '../db/migrations/001_tenants_and_users.sql'), 'utf8')
  const enumBody = /CREATE TYPE user_role AS ENUM \(([\s\S]*?)\);/.exec(sql)?.[1] ?? ''
  return [...enumBody.matchAll(/'([a-z_]+)'/g)].map((m) => m[1])
})()

interface Captured { status: number; body: unknown; cookies: string[] }

function fakeRes() {
  const out: Captured = { status: 200, body: undefined, cookies: [] }
  const res = {
    status(code: number) { out.status = code; return res },
    json(body: unknown) { out.body = body; return res },
    cookie(name: string) { out.cookies.push(name); return res },
  }
  return { res, out }
}

async function loginAs(role: string) {
  const creds = { plain: randomBytes(12).toString('base64url') }
  const row = {
    id: randomUUID(),
    tenant_id: randomUUID(),
    email: 'ui2.contract@example.test',
    password_hash: await bcrypt.hash(creds.plain, 4),
    role,
    is_active: true,
    failed_attempts: 0,
    locked_until: null,
    tenant_status: 'active',
  }
  // First query is the user lookup; the rest (reset attempts, store refresh token) just succeed.
  mockQuery.mockReset()
  mockQuery.mockResolvedValueOnce({ rows: [row], rowCount: 1 })
  mockQuery.mockResolvedValue({ rows: [], rowCount: 1 })
  const req = {
    body: { email: row.email, password: creds.plain, tenantSlug: 'ui2-contract' },
    ip: '127.0.0.1',
    headers: { 'user-agent': 'vitest' },
  }
  const { res, out } = fakeRes()
  await handleLogin(req as never, res as never)
  return { row, out }
}

describe('POST /api/v1/auth/login — the body the web client reads', () => {
  beforeEach(() => mockQuery.mockReset())

  it('the real handler answers a successful login with { data: { userId, tenantId, role, email } }', async () => {
    const { row, out } = await loginAs('owner')
    expect(out.status).toBe(200)
    expect(out.body).toEqual({ data: { userId: row.id, tenantId: row.tenant_id, role: 'owner', email: row.email } })
    // Tokens travel only as httpOnly cookies, never in the body the client parses.
    expect(out.cookies.length).toBeGreaterThanOrEqual(2)
  })

  it("the login screen's reader recovers the role, user and tenant the server sent", async () => {
    const { row, out } = await loginAs('owner')
    const session = sessionFromLoginResponse(out.body)
    expect(session.role).toBe('owner')
    expect(session.userId).toBe(row.id)
    expect(session.tenantId).toBe(row.tenant_id)
  })

  it('every role the server can store is a role the client recognises, and each one round-trips', async () => {
    expect(SERVER_ROLES.length).toBeGreaterThan(0)
    expect([...SERVER_ROLES].sort()).toEqual([...USER_ROLES].sort())
    for (const role of SERVER_ROLES) {
      const { out } = await loginAs(role)
      expect(sessionFromLoginResponse(out.body).role, role).toBe(role)
    }
  })

  it('fails closed: an unknown role or a malformed body grants no role', () => {
    for (const body of [undefined, null, {}, { data: null }, { data: { role: 'superuser' } }, { data: { role: 42 } }]) {
      expect(sessionFromLoginResponse(body).role).toBeUndefined()
    }
  })
})
