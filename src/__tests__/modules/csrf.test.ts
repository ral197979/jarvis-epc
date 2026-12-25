import { describe, it, expect, vi, beforeEach } from 'vitest'
import { withCsrf } from '../../modules/csrf'

const clear = () => { document.cookie = 'csrf_token=; path=/; max-age=0' }
const sentToken = (call: unknown[]) => new Headers((call[1] as RequestInit | undefined)?.headers).get('X-CSRF-Token')

describe('withCsrf', () => {
  let server: ReturnType<typeof vi.fn>
  let send: typeof fetch
  const saves = () => server.mock.calls.filter(c => c[0] !== '/api/v1/auth/csrf')
  const issued = () => server.mock.calls.length - saves().length

  beforeEach(() => {
    clear()
    let n = 0
    // As the API does: issuing a token sets the cookie the header must match.
    server = vi.fn(async (url: unknown) => {
      if (url === '/api/v1/auth/csrf') document.cookie = `csrf_token=t${++n}; path=/`
      return new Response('{}')
    })
    send = withCsrf(server as unknown as typeof fetch)
  })

  it('sends the cookie\'s token with a save, and keeps the other headers', async () => {
    await send('/api/v1/projects', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
    expect(sentToken(saves()[0]!)).toBe('t1')
    expect(new Headers((saves()[0]![1] as RequestInit).headers).get('Content-Type')).toBe('application/json')
  })

  it('asks for one token when several saves start together', async () => {
    await Promise.all(['a', 'b', 'c'].map(p => send(`/api/v1/${p}`, { method: 'PATCH' })))
    expect(issued()).toBe(1)
    expect(saves().map(sentToken)).toEqual(['t1', 't1', 't1'])
  })

  it('follows the cookie when another tab replaces it', async () => {
    await send('/api/v1/a', { method: 'DELETE' })
    document.cookie = 'csrf_token=other-tab; path=/'
    await send('/api/v1/b', { method: 'DELETE' })
    expect(sentToken(saves()[1]!)).toBe('other-tab')
  })

  it('never gives the token to another site, a read, a sign-in or a bearer client', async () => {
    document.cookie = 'csrf_token=secret; path=/'
    await send('https://elsewhere.example/api/v1/x', { method: 'POST' })
    await send('//elsewhere.example/api/v1/x', { method: 'POST' })
    await send('/api/v1/projects')
    await send('/api/v1/auth/login', { method: 'POST' })
    await send('/api/v1/x', { method: 'POST', headers: { Authorization: 'Bearer b' } })
    expect(saves().map(sentToken)).toEqual([null, null, null, null, null])
  })

  it('sends the token when an older screen attaches an empty bearer', async () => {
    await send('/api/v1/knowledge', { method: 'POST', headers: { Authorization: 'Bearer ' } })
    expect(sentToken(saves()[0]!)).toBe('t1')
  })

  it('still sends the save when no token can be issued, so the server gives the reason', async () => {
    server.mockImplementation(async (url: unknown) => { if (url === '/api/v1/auth/csrf') throw new Error('offline'); return new Response('{}', { status: 403 }) })
    expect((await send('/api/v1/a', { method: 'POST' })).status).toBe(403)
  })
})
