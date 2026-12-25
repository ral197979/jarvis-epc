/**
 * Shared request helper for the EPC registers.
 *
 * A failed request must reach the screen as a sentence: the server's own message
 * where it sends one, otherwise what the status code means to the user.
 */
export class ApiError extends Error {
  constructor(message: string, readonly status: number) { super(message) }
}

const BY_STATUS: Record<number, string> = {
  401: 'Your session has expired. Sign in again.',
  403: 'Your role does not allow this.',
  404: 'Not found, or not on a project you can access.',
}

type Json = Record<string, unknown> & { message?: string; error?: string; meta?: { pages?: number } }

async function request(path: string, init?: { method?: string; body?: unknown }): Promise<Json> {
  const res = await fetch(`/api/v1${path}`, {
    credentials: 'include',
    method: init?.method ?? 'GET',
    ...(init?.body !== undefined
      ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(init.body) }
      : {}),
  })
  const json = await res.json().catch(() => ({})) as Json
  if (!res.ok) {
    // With no session there is no token to send, and that check answers before the sign-in one does.
    if (json.error === 'csrf_validation_failed') throw new ApiError(BY_STATUS[401]!, 401)
    // `error` is a sentence on some routes and a code such as `not_found` on others.
    const sentence = json.error?.includes(' ') ? json.error : undefined
    throw new ApiError(json.message ?? sentence ?? BY_STATUS[res.status] ?? `Request failed (${res.status}).`, res.status)
  }
  return json
}

/** `key` names the payload for the older routes that answer `{ bidPackages: […] }` instead of `{ data }`. */
export async function api<T = unknown>(path: string, init?: { method?: string; body?: unknown; key?: string }): Promise<T> {
  return (await request(path, init))[init?.key ?? 'data'] as T
}

/** Every page of a list. Long lists arrive in pages, and showing only the first would hide records without saying so. */
export async function apiList<T>(path: string, key = 'data'): Promise<T[]> {
  const first = await request(path)
  const rows = [...(first[key] as T[] | undefined ?? [])]
  for (let page = 2; page <= (first.meta?.pages ?? 1); page++) {
    rows.push(...((await request(`${path}${path.includes('?') ? '&' : '?'}page=${page}`))[key] as T[] | undefined ?? []))
  }
  return rows
}

export const errorText = (e: unknown): string => e instanceof Error ? e.message : 'Something went wrong.'
