/**
 * Storage health probe — DR gap G17.
 *
 * `GET /api/v1/health` used to report storage by echoing STORAGE_BACKEND:
 *
 *     storage: process.env['STORAGE_BACKEND'] ?? 'local'
 *
 * So it said `s3` whenever the env var said `s3`, regardless of whether the
 * bucket existed, the credentials worked, or Tigris was reachable. Drill 2
 * (2026-12-20) booted the app with deliberately invalid Tigris credentials and
 * health still returned `status: ok, storage: s3` — meaning a recovery could be
 * declared complete with a non-functional object store.
 *
 * The obvious fix — reuse objectExists() — would have reproduced the bug: it
 * ends in `catch { return false }`, which cannot distinguish "no such object"
 * from "bad credentials". health() must therefore surface backend failures.
 * These tests pin exactly that distinction.
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { describe, it, expect, beforeEach, afterEach } from 'vitest'

const VARS = [
  'STORAGE_BACKEND', 'BUCKET_NAME', 'AWS_ENDPOINT_URL_S3',
  'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_REGION', 'STORAGE_LOCAL_DIR',
] as const

let saved: Record<string, string | undefined> = {}

beforeEach(() => { saved = {}; for (const v of VARS) saved[v] = process.env[v] })
afterEach(() => {
  for (const v of VARS) {
    if (saved[v] === undefined) delete process.env[v]
    else process.env[v] = saved[v] as string
  }
})

async function freshStorage() {
  const mod = await import('../files/storage')
  mod._resetStorage()
  return mod
}

describe('local backend health', () => {
  it('reports ok when the upload directory is writable', async () => {
    process.env['STORAGE_BACKEND'] = 'local'
    const { getStorage } = await freshStorage()
    const h = await getStorage().health()
    expect(h.ok).toBe(true)
    expect(typeof h.latencyMs).toBe('number')
    expect(h.error).toBeUndefined()
  })
})

describe('s3 backend health — the G17 regression', () => {
  const cfg = () => {
    process.env['STORAGE_BACKEND']      = 's3'
    process.env['BUCKET_NAME']          = 'denver-test-bucket'
    process.env['AWS_ENDPOINT_URL_S3']  = 'https://127.0.0.1:1'   // nothing listening
    process.env['AWS_ACCESS_KEY_ID']    = 'test-key-id'
    process.env['AWS_SECRET_ACCESS_KEY'] = 'test-secret'
    process.env['AWS_REGION']           = 'auto'
  }

  it('reports NOT ok when the bucket is unreachable', async () => {
    cfg()
    const { getStorage } = await freshStorage()
    const h = await getStorage().health()
    expect(h.ok).toBe(false)
    expect(h.error).toBeDefined()
  }, 30_000)

  it('names the bucket in the error but never leaks credentials', async () => {
    cfg()
    const { getStorage } = await freshStorage()
    const h = await getStorage().health()
    expect(h.error).toContain('denver-test-bucket')
    expect(h.error).not.toContain('test-secret')
    expect(h.error).not.toContain('test-key-id')
  }, 30_000)

  it('does not behave like objectExists, which swallows the failure', async () => {
    cfg()
    const { getStorage } = await freshStorage()
    const s = getStorage()
    // objectExists cannot tell a broken backend from a missing key: both false.
    await expect(s.objectExists('anything')).resolves.toBe(false)
    // health() must distinguish, or G17 is still open.
    const h = await s.health()
    expect(h.ok).toBe(false)
  }, 30_000)
})
