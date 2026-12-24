/**
 * Denver Engineering — CSRF token on every save.
 *
 * The API refuses a cookie-authenticated POST/PUT/PATCH/DELETE unless its
 * `X-CSRF-Token` header matches the `csrf_token` cookie (api/middleware/csrf.ts).
 * The screens call `fetch` directly, so the header is added here, once, instead of
 * at every call. It goes only to this origin's own API, never to another site.
 */
const COOKIE = 'csrf_token'
const SAFE   = new Set(['GET', 'HEAD', 'OPTIONS'])

// Read on every save: another tab may have replaced the token since the last one.
const cookieToken = (): string | undefined =>
  document.cookie.split('; ').find(c => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1) || undefined

export function withCsrf(send: typeof fetch): typeof fetch {
  let issuing: Promise<unknown> | null = null
  const token = async (): Promise<string | undefined> => {
    if (!cookieToken()) {
      // Saves that start together share one request, or each would replace the other's token.
      issuing ??= send('/api/v1/auth/csrf', { credentials: 'include' }).catch(() => undefined).finally(() => { issuing = null })
      await issuing
    }
    return cookieToken()
  }

  return async (input, init) => {
    if (input instanceof Request || SAFE.has((init?.method ?? 'GET').toUpperCase())) return send(input, init)
    const url = new URL(input, window.location.href)
    const headers = new Headers(init?.headers)
    // Signing in has no session to protect yet; a bearer token is not sent by the browser on its own.
    // Some older screens send "Bearer " with nothing after it. They are signed in by cookie, so they need the token too.
    const bearer = /^Bearer \S/.test(headers.get('Authorization') ?? '')
    if (url.origin !== window.location.origin || !url.pathname.startsWith('/api/') || url.pathname === '/api/v1/auth/login' || bearer) {
      return send(input, init)
    }
    const t = await token()
    if (t) headers.set('X-CSRF-Token', t)
    return send(input, { ...init, headers })
  }
}

export function installCsrf(): void {
  window.fetch = withCsrf(window.fetch.bind(window))
}
