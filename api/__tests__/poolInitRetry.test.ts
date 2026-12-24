/**
 * initPool() connect retry — DR gap G14.
 *
 * Two production `npm run db:migrate` runs failed inside initPool, and a third
 * minutes later, with nothing changed, succeeded. The cause was never found:
 * DB_SSL and cold-start latency were both investigated and disproven (runbook
 * §7.4). initPool made a single attempt and, in production, exited the process.
 *
 * These tests do not prove G14 is fixed — it is not, and the gap stays open.
 * They pin the properties the retry is supposed to have:
 *
 *   1. a transient failure is survived;
 *   2. the retry is BOUNDED, including when the connection succeeds and then
 *      the probe query never answers, which `connectionTimeoutMillis` does NOT
 *      cover — server.ts binds its port only after initPool(), so an unbounded
 *      hang there burns fly.toml's 60s grace_period and fails the deploy;
 *   3. a client that failed the probe is destroyed, not returned to the pool.
 *
 * Fake timers throughout: the real worst case is ~19s, and the suite should not
 * pay that.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

interface FakeClient {
  query: () => Promise<{ rows: { now: Date }[] }>
  release: (err?: unknown) => void
}

/** Mutable across tests; the hoisted pg mock reads it on every connect(). */
const state: {
  attempts: number
  released: unknown[]
  onConnect: (attempt: number) => Promise<FakeClient>
} = {
  attempts: 0,
  released: [],
  onConnect: async () => ({ query: async () => ({ rows: [] as never[] }), release: () => {} }),
}

const okClient = (): FakeClient => ({
  query:   async () => ({ rows: [{ now: new Date('2026-12-24T00:00:00Z') }] }),
  release: (err?: unknown) => { state.released.push(err ?? null) },
})

const pgErr = (code: string, message = 'nope') => Object.assign(new Error(message), { code })

vi.mock('pg', () => {
  class Pool {
    // poolHealthy() reads totalCount; without these the getters are undefined
    // and `undefined >= 0` is false, which looks like a product bug but is not.
    totalCount = 0
    idleCount = 0
    waitingCount = 0
    on(): this { return this }
    async connect(): Promise<FakeClient> { state.attempts += 1; return state.onConnect(state.attempts) }
    async query(): Promise<{ rows: never[] }> { return { rows: [] } }
    async end(): Promise<void> {}
  }
  return { Pool, default: { Pool } }
})

/** Fresh module each test: _pool and _poolReady are module-level state. */
async function freshPool() {
  vi.resetModules()
  return await import('../db/pool')
}

let savedEnv: Record<string, string | undefined>
beforeEach(() => {
  savedEnv = { NODE_ENV: process.env['NODE_ENV'], DATABASE_URL: process.env['DATABASE_URL'] }
  // Never 'production' here: that branch calls process.exit(1), which would
  // take the test runner down with it.
  process.env['NODE_ENV'] = 'test'
  process.env['DATABASE_URL'] = 'postgres://u@h:5432/db'
  state.attempts = 0
  state.released = []
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v
  }
  vi.restoreAllMocks()
})

/**
 * Drive the fake clock far enough to cover every backoff and probe timeout.
 *
 * Call order matters: attach the expectation to initPool()'s promise BEFORE
 * advancing the clock. Advancing first lets the promise settle while nothing is
 * handling it, which Node reports as an unhandled rejection - vitest then exits
 * non-zero while still printing "Test Files 1 passed", so it is easy to miss.
 */
const runOut = () => vi.advanceTimersByTimeAsync(60_000)

describe('initPool retries a transient connect failure', () => {
  it('survives a failure that clears on the second attempt', async () => {
    state.onConnect = async (n) => {
      if (n === 1) throw pgErr('ECONNRESET', 'connection reset by peer')
      return okClient()
    }
    const { initPool, poolHealthy } = await freshPool()
    const settled = expect(initPool()).resolves.toBeUndefined()
    await runOut()
    await settled
    expect(state.attempts).toBe(2)
    expect(poolHealthy()).toBe(true)
  })

  it('gives up after a bounded number of attempts rather than retrying forever', async () => {
    state.onConnect = async () => { throw pgErr('ECONNREFUSED', 'connection refused') }
    const { initPool } = await freshPool()
    const settled = expect(initPool()).rejects.toThrow(/connection refused/)
    await runOut()
    await settled
    expect(state.attempts).toBe(3)
  })

  it('retries a credential rejection too, rather than guessing which codes are hopeless', async () => {
    // An earlier revision short-circuited on 28P01/28000/3D000. Dropped: the
    // saving was ~4s, not the ~19s claimed (an auth rejection fails in
    // milliseconds, it does not wait out connectionTimeoutMillis), and 3D000
    // can legitimately appear while a Neon branch is still provisioning —
    // precisely the DR restore G14 was found in.
    state.onConnect = async () => { throw pgErr('28P01', 'password authentication failed') }
    const { initPool } = await freshPool()
    const settled = expect(initPool()).rejects.toThrow(/password authentication failed/)
    await runOut()
    await settled
    expect(state.attempts).toBe(3)
  })
})

describe('initPool bounds the startup probe', () => {
  it('does not hang when the connection succeeds but the probe never answers', async () => {
    // connectionTimeoutMillis bounds connect() only. Nothing in the repo sets
    // statement_timeout or query_timeout, so without an explicit cap this
    // awaits TCP retransmit — minutes — with no listener ever binding.
    state.onConnect = async () => ({
      query:   () => new Promise<never>(() => {}),   // never settles
      release: (err?: unknown) => { state.released.push(err ?? null) },
    })
    const { initPool } = await freshPool()
    const settled = expect(initPool()).rejects.toThrow(/startup probe exceeded/)
    await runOut()
    await settled
    expect(state.attempts).toBe(3)
  })
})

describe('initPool does not leak or recycle a bad client', () => {
  it('destroys the client when the probe query throws, instead of returning it', async () => {
    // release() is called WITH the error, which makes pg-pool destroy the
    // client rather than return it to the idle pool. Without that, the next
    // attempt can be handed the same idle session back and fail identically —
    // a retry onto a session-sticky fault is no retry at all.
    state.onConnect = async () => ({
      query:   async () => { throw new Error('probe exploded') },
      release: (err?: unknown) => { state.released.push(err ?? null) },
    })
    const { initPool } = await freshPool()
    const settled = expect(initPool()).rejects.toThrow(/probe exploded/)
    await runOut()
    await settled
    expect(state.attempts).toBe(3)
    expect(state.released).toHaveLength(3)
    expect(state.released.every(e => e instanceof Error)).toBe(true)
  })
})
