/**
 * Denver Engineering — shared pieces for the EPC lifecycle services.
 */
import type { PoolClient } from 'pg'

/** A business rule said no. The message is written for the person using the screen. */
export class RuleError extends Error {
  constructor(message: string, readonly status: 404 | 409 | 422 = 409) { super(message) }
}

export const notFound = (what: string): RuleError => new RuleError(`${what} not found.`, 404)

type Raw = Record<string, unknown>
const sentence = (key: string): string => {
  const words = key.replace(/_/g, ' ').replace(/([A-Z])/g, ' $1').toLowerCase()
  return words.charAt(0).toUpperCase() + words.slice(1)
}

/**
 * Reads named fields out of a request body.
 *
 * Every service input is built field by field through this, never by spreading
 * the body, so a caller cannot smuggle in an id the route already authorized or
 * a state that belongs to a transition.
 */
export class Body {
  private readonly raw: Raw
  constructor(raw: unknown) { this.raw = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Raw : {} }

  has(key: string): boolean { return Object.prototype.hasOwnProperty.call(this.raw, key) }

  text(key: string, max = 4000): string | null {
    const v = this.raw[key]
    if (v == null || (typeof v === 'string' && v.trim() === '')) return null
    if (typeof v !== 'string') throw new RuleError(`${sentence(key)} must be text.`, 422)
    if (v.trim().length > max) throw new RuleError(`${sentence(key)} must be ${max} characters or fewer.`, 422)
    return v.trim()
  }
  requiredText(key: string, max = 4000): string { return this.need(key, this.text(key, max)) }

  number(key: string, min = -Infinity, max = 1e15): number | null {
    const v = this.raw[key]
    if (v == null || v === '') return null
    const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN
    if (!Number.isFinite(n)) throw new RuleError(`${sentence(key)} must be a number.`, 422)
    if (n < min) throw new RuleError(`${sentence(key)} must be ${min.toLocaleString('en-US')} or more.`, 422)
    if (n > max) throw new RuleError(`${sentence(key)} must be ${max.toLocaleString('en-US')} or less.`, 422)
    return n
  }
  requiredNumber(key: string, min?: number, max?: number): number { return this.need(key, this.number(key, min, max)) }

  integer(key: string, min = 0, max = 1_000_000): number | null {
    const n = this.number(key, min, max)
    if (n != null && !Number.isInteger(n)) throw new RuleError(`${sentence(key)} must be a whole number.`, 422)
    return n
  }

  date(key: string): string | null {
    const v = this.text(key, 40)
    if (v == null) return null
    const d = v.slice(0, 10)
    const parsed = new Date(`${d}T00:00:00Z`)
    // The round trip rejects dates such as 2026-02-31, which Date would roll over.
    if (!/^\d{4}-\d{2}-\d{2}/.test(v) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== d) {
      throw new RuleError(`${sentence(key)} must be a date (YYYY-MM-DD).`, 422)
    }
    return d
  }
  requiredDate(key: string): string { return this.need(key, this.date(key)) }

  timestamp(key: string): string {
    const v = this.requiredText(key, 40)
    const t = new Date(v)
    if (Number.isNaN(t.getTime())) throw new RuleError(`${sentence(key)} must be a date and time.`, 422)
    return t.toISOString()
  }

  boolean(key: string): boolean | null {
    const v = this.raw[key]
    if (v == null) return null
    if (typeof v !== 'boolean') throw new RuleError(`${sentence(key)} must be true or false.`, 422)
    return v
  }

  oneOf<T extends string>(key: string, allowed: readonly T[]): T | null {
    const v = this.text(key, 60)
    if (v == null) return null
    if (!(allowed as readonly string[]).includes(v)) throw new RuleError(`${sentence(key)} must be one of: ${allowed.join(', ')}.`, 422)
    return v as T
  }
  requiredOneOf<T extends string>(key: string, allowed: readonly T[]): T { return this.need(key, this.oneOf(key, allowed)) }

  uuid(key: string): string | null {
    const v = this.text(key, 40)
    if (v != null && !isUuid(v)) throw new RuleError(`${sentence(key)} is not a valid id.`, 422)
    return v
  }
  requiredUuid(key: string): string { return this.need(key, this.uuid(key)) }

  private need<T>(key: string, v: T | null): T {
    if (v == null) throw new RuleError(`${sentence(key)} is required.`, 422)
    return v
  }
}

export const isUuid = (v: string): boolean => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)

export const num = (v: unknown): number => Number(v ?? 0)
export const today = (): string => new Date().toISOString().slice(0, 10)

/** Later than today in every time zone. The server does not know the user's, and east of UTC the day starts sooner. */
export const isFuture = (day: string): boolean => day > new Date(Date.now() + 14 * 3_600_000).toISOString().slice(0, 10)

/**
 * A vendor the business may deal with. Looked up under RLS because foreign-key
 * checks are not: an id from another tenant would otherwise satisfy the FK.
 */
export async function usableVendor(client: PoolClient, vendorId: string): Promise<{ id: string; name: string }> {
  const v = (await client.query(
    `SELECT id, name, status::text FROM vendors WHERE id=$1 AND tenant_id=current_setting('app.current_tenant_id',true)::uuid`, [vendorId])).rows[0]
  if (!v) throw notFound('Vendor')
  if (v.status === 'suspended' || v.status === 'blacklisted') throw new RuleError(`${v.name} is ${v.status} and cannot be used.`)
  return v
}

/**
 * Follows `WITH gone AS (DELETE … RETURNING *)` and keeps what a removed record
 * said in the audit log, in the same statement, so neither can happen without
 * the other. The DELETE stays written out in each service: the ADR-014 inventory
 * finds the table a route changes by reading it.
 */
export const logRemoval = (table: string, userParam: string): string =>
  `logged AS (INSERT INTO audit_log (tenant_id, user_id, action, resource, resource_id, old_data)
              SELECT tenant_id, ${userParam}::uuid, 'delete'::audit_action, '${table}', id, to_jsonb(gone) FROM gone)`
