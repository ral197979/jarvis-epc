/**
 * Denver Engineering — PostgreSQL Connection Pool
 * ─────────────────────────────────────────
 * v4.26.0 — Production database layer.
 *
 * Features:
 *   - pg-pool with configurable min/max connections
 *   - Health-check query on startup
 *   - Tenant context injection via SET LOCAL app.current_tenant_id
 *   - Query helper with automatic tenant scoping
 *   - Transaction helper that enforces tenant context
 *   - Graceful shutdown hook
 *
 * Environment variables:
 *   DATABASE_URL  — full connection string (preferred, e.g. Neon/Supabase/RDS)
 *   DB_HOST, DB_PORT, DB_NAME, DB_USER, DB_PASSWORD — individual overrides
 *   DB_POOL_MIN   — minimum idle connections (default: 2)
 *   DB_POOL_MAX   — maximum connections     (default: 20)
 *   DB_SSL        — 'true' to force SSL (required for cloud PG providers)
 */

import { Pool, PoolClient, QueryResult, QueryResultRow } from 'pg'
import { slog } from '../../src/modules/observability/index'
import { captureError, flushErrorTracking } from '../services/observability/errorTracking'

// ─── Build pool config ────────────────────────────────────────────────────────

const DATABASE_URL = process.env['DATABASE_URL']
// AUD-002 / AUDIT-P0-06: optional NON-OWNER application role connection
// string. When set, tenant (request-path) queries run through this role so
// PostgreSQL Row Level Security is actually ENFORCED. PostgreSQL exempts a
// table's OWNER from RLS unless FORCE is set, so connecting tenant traffic as
// the owner silently disarms every tenant_isolation policy. Provision role
// `jarvis_app` (NOBYPASSRLS, see migration 075) and point this at it to
// activate the database-level isolation backstop.
//
// This used to silently fall back to the owner pool when unset — the exact
// bug class AUD-002 was meant to close, just moved into an opt-in default
// instead of a fail-closed one. The audit found the shipped deploy runbook
// (docs/deploy/fly-neon-upstash.md) even instructs operators to skip it. In
// production this is now a hard boot-time failure, mirroring the existing
// JWT_SECRET precedent below — a tenant-isolation backstop that's silently
// absent in production is a worse failure mode than one that's loud and
// blocks deployment until it's configured. Non-production environments keep
// the previous (documented, non-breaking) fallback, with a loud warning.
const DATABASE_URL_APP = process.env['DATABASE_URL_APP']

if (!DATABASE_URL_APP) {
  if (process.env['NODE_ENV'] === 'production') {
    slog('ERROR', 'db', '[pool] FATAL — DATABASE_URL_APP not set in production: tenant queries would silently run as the RLS-exempt table owner', {})
    process.exit(1)
  } else {
    slog('WARN', 'db', '[pool] DATABASE_URL_APP not set — tenantQuery()/tenantTransaction() are using the owner pool; RLS is not enforced as a backstop (app-layer WHERE clauses are the only tenant isolation control)', {})
  }
}

function makePoolConfig(url: string | undefined): Record<string, unknown> {
  return url
    ? {
        connectionString: url,
        ssl: process.env['DB_SSL'] === 'true' ? { rejectUnauthorized: false } : undefined,
      }
    : {
        host:     process.env['DB_HOST']     ?? 'localhost',
        port:     Number(process.env['DB_PORT'])   || 5432,
        database: process.env['DB_NAME']     ?? 'denver_engineering',
        user:     process.env['DB_USER']     ?? 'jarvis',
        password: process.env['DB_PASSWORD'] ?? '',
        ssl:      process.env['DB_SSL'] === 'true' ? { rejectUnauthorized: false } : undefined,
      }
}

const poolConfig = makePoolConfig(DATABASE_URL)

const _commonPoolOpts = {
  min:             Number(process.env['DB_POOL_MIN']) || 2,
  max:             Number(process.env['DB_POOL_MAX']) || 20,
  idleTimeoutMillis:    30_000,
  connectionTimeoutMillis: 5_000,
}

// Privileged/system pool — workers, migrations, cross-tenant admin (plain query()).
const _pool = new Pool({ ...poolConfig, ..._commonPoolOpts })

// Tenant request-path pool — non-owner role when DATABASE_URL_APP is provided,
// otherwise the same pool (non-breaking default).
const _appPool = DATABASE_URL_APP
  ? new Pool({ ...makePoolConfig(DATABASE_URL_APP), ..._commonPoolOpts })
  : _pool

// ─── Pool error handler ────────────────────────────────────────────────────────

_pool.on('error', (err) => {
  slog('ERROR', 'db', '[pool] Unexpected idle client error', { message: err.message })
})

// ─── Startup health check ─────────────────────────────────────────────────────

let _poolReady = false

/**
 * Attempts for the initial connect, the waits between them, and the cap on the
 * startup probe query.
 *
 * DR gap G14: two production `npm run db:migrate` runs failed here, and a third
 * minutes later, with nothing changed, succeeded. The cause was never found.
 * Two hypotheses were investigated and both disproven - DB_SSL was irrelevant
 * (the Neon URI already carries sslmode=require, and DB_SSL=true actually
 * DISABLES certificate verification) and cold starts connect in 3-6s, 4 of 4
 * (runbook section 7.4).
 *
 * So this does NOT claim to fix G14, and the gap stays open. It makes a
 * transient failure survivable rather than fatal, and records what failed.
 *
 * PROBE_TIMEOUT_MS exists because connectionTimeoutMillis bounds only
 * _pool.connect(); client.query() is unbounded, and nothing in this repo sets
 * statement_timeout or query_timeout. A half-open socket - TLS completes, then
 * the session goes silent - would otherwise hang the probe on TCP retransmit
 * for minutes. server.ts binds its port only AFTER initPool(), so that hang
 * would burn fly.toml's 60s health-check grace_period and fail the deploy: the
 * exact outcome the bound below is meant to prevent. It is deliberately NOT the
 * pool-wide query_timeout, which would also cap every request and every
 * migration DDL (migrate.ts runs `client.query(sql)` on this pool) and so could
 * kill a long migration mid-deploy.
 *
 * Worst case is therefore bounded at 3 x max(5s connect, 5s probe) + 1s + 3s
 * backoff, about 19s, inside the 60s grace period. Measured at 19,386 ms
 * against a blackhole address.
 */
const INIT_ATTEMPTS = 3
const INIT_BACKOFF_MS = [1_000, 3_000]
const PROBE_TIMEOUT_MS = 5_000

export async function initPool(): Promise<void> {
  let lastErr: unknown
  let attempt = 0

  while (attempt < INIT_ATTEMPTS) {
    attempt += 1
    try {
      const client = await _pool.connect()
      let time = 'unknown'
      let probeErr: Error | undefined
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const result = await Promise.race([
          client.query<{ now: Date }>('SELECT NOW() AS now'),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(
              () => reject(new Error(`startup probe exceeded ${PROBE_TIMEOUT_MS}ms`)),
              PROBE_TIMEOUT_MS,
            )
          }),
        ])
        time = result.rows[0]?.now?.toISOString() ?? 'unknown'
      } catch (err) {
        probeErr = err instanceof Error ? err : new Error(String(err))
        throw err
      } finally {
        if (timer) clearTimeout(timer)
        // release() moved into a finally because the retry can now reach this
        // path more than once; previously a throwing probe leaked the client
        // once and the process was exiting anyway.
        //
        // The error is passed on purpose, which destroys the client instead of
        // returning it. A client that just failed to answer SELECT NOW() is
        // suspect, and on a probe timeout its query is still in flight, so
        // handing it back would poison the idle pool. It also stops the next
        // attempt from being handed the same idle session back and repeating
        // the identical failure - a retry onto a session-sticky fault is no
        // retry at all. Outside startup this trade would be wrong: there,
        // destroying a healthy connection over one server-side SQLSTATE costs
        // more than it saves.
        client.release(probeErr)
      }
      _poolReady = true
      slog('INFO', 'db', attempt > 1
        ? `[pool] PostgreSQL connected on attempt ${attempt}/${INIT_ATTEMPTS} (DR G14: a retry was needed)`
        : '[pool] PostgreSQL connected', {
        time,
        host: (poolConfig as Record<string, unknown>)['host'] ?? 'via DATABASE_URL',
        ...(attempt > 1 ? { attempt, of: INIT_ATTEMPTS } : {}),
      })
      return
    } catch (err) {
      lastErr = err
      const msg = err instanceof Error ? err.message : String(err)
      const code = (err as { code?: string } | undefined)?.code

      if (attempt >= INIT_ATTEMPTS) break

      const waitMs = INIT_BACKOFF_MS[attempt - 1]
      // The detail goes in the MESSAGE, not the data argument: slog() logs only
      // `[JARVIS:<category>] <msg>` to the console and puts `data` in a
      // 200-entry in-memory array that nothing drains and process.exit(1)
      // destroys. Fields passed as data are invisible in `fly logs`, which is
      // the actual reason the first two G14 failures left nothing to diagnose.
      slog('WARN', 'db',
        `[pool] connect attempt ${attempt}/${INIT_ATTEMPTS} failed (${code ?? 'no code'}): ${msg} — retrying in ${waitMs}ms`,
        { attempt, of: INIT_ATTEMPTS, waitMs, ...(code ? { code } : {}) })
      await new Promise(resolve => setTimeout(resolve, waitMs))
    }
  }

  const msg = lastErr instanceof Error ? lastErr.message : String(lastErr)
  const code = (lastErr as { code?: string } | undefined)?.code
  slog('ERROR', 'db',
    `[pool] Failed to connect to PostgreSQL after ${attempt}/${INIT_ATTEMPTS} attempts (${code ?? 'no code'}): ${msg}`,
    { attempt, of: INIT_ATTEMPTS, ...(code ? { code } : {}) })
  if (process.env['NODE_ENV'] === 'production') {
    // AUDIT-P0-09: slog's underlying console.error is synchronous so this
    // specific line isn't at risk of the pino-transport loss the audit
    // flagged elsewhere, but the failure never reached Sentry/error
    // tracking before this — flush it so it does, on the same bounded
    // timeout as every other fatal exit path.
    //
    // The flush alone did not achieve that: nothing here ever enqueued the
    // error, Sentry.init does not enable captureConsoleIntegration, and so
    // flushErrorTracking() was flushing an empty queue. captureError() is what
    // actually puts the failure in front of a human.
    captureError(lastErr, { route: 'initPool' })
    await flushErrorTracking(2000)
    process.exit(1)
  }
  throw lastErr
}

// ─── Query helpers ────────────────────────────────────────────────────────────

/**
 * Run a query without tenant context (for admin / migration use only).
 */
export async function query<T extends QueryResultRow = QueryResultRow>(
  text: string,
  values?: unknown[],
): Promise<QueryResult<T>> {
  const start = Date.now()
  const result = await _pool.query<T>(text, values)
  const duration = Date.now() - start
  if (duration > 500) {
    slog('WARN', 'db', '[query] Slow query', { duration, text: text.slice(0, 120) })
  }
  return result
}

/**
 * Run a query scoped to a specific tenant.
 * Sets `app.current_tenant_id` for the duration of the query
 * so that PostgreSQL Row Level Security policies apply correctly.
 */
export async function tenantQuery<T extends QueryResultRow = QueryResultRow>(
  tenantId: string,
  text: string,
  values?: unknown[],
): Promise<QueryResult<T>> {
  const client = await _appPool.connect()   // AUD-002: non-owner role → RLS enforced
  try {
    await client.query('BEGIN')
    await client.query("SELECT set_config('app.current_tenant_id', $1, true)", [tenantId])
    const start  = Date.now()
    const result = await client.query<T>(text, values)
    const duration = Date.now() - start
    await client.query('COMMIT')
    if (duration > 500) {
      slog('WARN', 'db', '[tenantQuery] Slow query', { tenantId, duration, text: text.slice(0, 120) })
    }
    return result
  } catch (err) {
    try { await client.query('ROLLBACK') } catch {}
    throw err
  } finally {
    client.release()
  }
}

/**
 * Run multiple queries in a single transaction with tenant context.
 * Rolls back automatically on error.
 */
export async function tenantTransaction<T>(
  tenantId: string,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await _appPool.connect()   // AUD-002: non-owner role → RLS enforced
  try {
    await client.query('BEGIN')
    await client.query("SELECT set_config('app.current_tenant_id', $1, true)", [tenantId])
    const result = await fn(client)
    await client.query('COMMIT')
    return result
  } catch (err) {
    await client.query('ROLLBACK')
    throw err
  } finally {
    client.release()
  }
}

// ─── Pool health ──────────────────────────────────────────────────────────────

export function poolHealthy(): boolean {
  return _poolReady && _pool.totalCount >= 0
}

export function poolStats() {
  return {
    total:   _pool.totalCount,
    idle:    _pool.idleCount,
    waiting: _pool.waitingCount,
  }
}

// ─── Graceful shutdown ────────────────────────────────────────────────────────

process.on('SIGTERM', async () => {
  slog('INFO', 'db', '[pool] Draining connections on SIGTERM')
  await _pool.end()
  if (_appPool !== _pool) { try { await _appPool.end() } catch { /* ignore */ } }
})

export { _pool as pool }
