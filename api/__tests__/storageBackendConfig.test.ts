/**
 * Storage backend selection — the configuration half of DR gap G1.
 *
 * Production ran `STORAGE_BACKEND=local` with no Fly volume mounted, so every
 * uploaded file lived on ephemeral container storage while its metadata row
 * persisted in Postgres. A database restore therefore produced documents whose
 * bytes were gone. Moving to the `s3` backend closes that, but only if the
 * configuration is actually honoured — and two silent-degradation paths meant
 * it might not be:
 *
 *   1. `fly storage create` provisions Tigris and sets BUCKET_NAME and
 *      AWS_ENDPOINT_URL_S3. The client only read S3_BUCKET and S3_ENDPOINT, so
 *      a correctly-provisioned bucket was ignored and the client pointed at
 *      real AWS S3 with a default bucket name.
 *   2. Any unrecognised STORAGE_BACKEND value fell through to local disk. A
 *      typo in production config would reintroduce ephemeral storage without a
 *      single error being logged.
 *
 * Both fail loudly now. These tests pin that, because a storage backend that
 * quietly degrades to ephemeral disk is indistinguishable from the data-loss
 * bug it was introduced to fix.
 */
import fs from 'node:fs'
import path from 'node:path'
import { describe, it, expect, beforeEach, afterEach } from 'vitest'

const S3_VARS = [
  'STORAGE_BACKEND', 'S3_BUCKET', 'BUCKET_NAME', 'S3_ENDPOINT',
  'AWS_ENDPOINT_URL_S3', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY',
  'AWS_REGION', 'S3_FORCE_PATH_STYLE',
] as const

let saved: Record<string, string | undefined> = {}

/** Reset the singleton so the next getStorage() re-reads env. */
async function freshStorage() {
  const mod = await import('../files/storage')
  mod._resetStorage()
  return mod
}

/** Host of a presigned PUT URL: `<bucket>.<endpoint host>` for the s3 backend. */
async function presignedHost(): Promise<string> {
  const { getStorage } = await freshStorage()
  const { uploadUrl } = await getStorage().presignUpload('probe/key.pdf')
  return new URL(uploadUrl).host
}

beforeEach(() => {
  saved = {}
  for (const k of S3_VARS) { saved[k] = process.env[k]; delete process.env[k] }
})

afterEach(async () => {
  for (const k of S3_VARS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  const mod = await import('../files/storage')
  mod._resetStorage()
})

describe('an unrecognised STORAGE_BACKEND is refused rather than silently made ephemeral', () => {
  it('throws instead of falling back to local disk', async () => {
    process.env['STORAGE_BACKEND'] = 's3-tigris'   // plausible typo
    const { getStorage } = await freshStorage()
    expect(() => getStorage()).toThrow(/Unknown STORAGE_BACKEND/)
  })

  it('names the value it rejected, so the config error is diagnosable', async () => {
    process.env['STORAGE_BACKEND'] = 'S33'
    const { getStorage } = await freshStorage()
    expect(() => getStorage()).toThrow(/'s33'/)
  })

  it('still accepts the two real backends, case- and whitespace-insensitively', async () => {
    process.env['STORAGE_BACKEND'] = '  LOCAL '
    const { getStorage } = await freshStorage()
    expect(() => getStorage()).not.toThrow()
  })

  it('defaults to local when unset, as before', async () => {
    const { getStorage } = await freshStorage()
    expect(() => getStorage()).not.toThrow()
  })
})

describe('a half-configured s3 backend refuses to start', () => {
  it('refuses when no bucket is configured under either name', async () => {
    process.env['STORAGE_BACKEND']        = 's3'
    process.env['AWS_ACCESS_KEY_ID']      = 'test-access-key-id'
    process.env['AWS_SECRET_ACCESS_KEY']  = 'test-secret-value'
    const { getStorage } = await freshStorage()
    expect(() => getStorage()).toThrow(/S3_BUCKET \(or BUCKET_NAME\)/)
  })

  it('refuses when credentials are absent, rather than constructing a client that fails later', async () => {
    process.env['STORAGE_BACKEND'] = 's3'
    process.env['S3_BUCKET']       = 'denver-docs'
    const { getStorage } = await freshStorage()
    expect(() => getStorage()).toThrow(/AWS_ACCESS_KEY_ID/)
  })

  it('explains why it refuses, naming the ephemeral-storage consequence', async () => {
    process.env['STORAGE_BACKEND'] = 's3'
    const { getStorage } = await freshStorage()
    expect(() => getStorage()).toThrow(/ephemeral/i)
  })

  it('reports every missing variable at once, not just the first', async () => {
    process.env['STORAGE_BACKEND'] = 's3'
    const { getStorage } = await freshStorage()
    let message = ''
    try { getStorage() } catch (e) { message = (e as Error).message }
    expect(message).toMatch(/S3_BUCKET/)
    expect(message).toMatch(/AWS_ACCESS_KEY_ID/)
    expect(message).toMatch(/AWS_SECRET_ACCESS_KEY/)
  })
})

describe('the names Fly’s Tigris provisioning actually sets are honoured', () => {
  it('accepts BUCKET_NAME, which is what `fly storage create` writes', async () => {
    process.env['STORAGE_BACKEND']       = 's3'
    process.env['BUCKET_NAME']           = 'denver-epc-docs'
    process.env['AWS_ACCESS_KEY_ID']     = 'test-access-key-id'
    process.env['AWS_SECRET_ACCESS_KEY'] = 'test-secret-value'
    const { getStorage } = await freshStorage()
    expect(() => getStorage()).not.toThrow()
  })

  it('prefers an explicit S3_BUCKET over the Fly-provisioned BUCKET_NAME', async () => {
    process.env['STORAGE_BACKEND']       = 's3'
    process.env['S3_BUCKET']             = 'explicit-bucket'
    process.env['BUCKET_NAME']           = 'fly-provisioned-bucket'
    process.env['AWS_ACCESS_KEY_ID']     = 'test-access-key-id'
    process.env['AWS_SECRET_ACCESS_KEY'] = 'test-secret-value'
    const host = await presignedHost()
    expect(host).toMatch(/^explicit-bucket\./)
  })

  it('starts with only the variables `fly storage create` provides, and targets Tigris', async () => {
    // Exactly the set Fly documents writing onto the app; nothing hand-added.
    // A presigned URL is signed locally (no network), so its host shows which
    // bucket and endpoint the client would really talk to.
    process.env['STORAGE_BACKEND']       = 's3'
    process.env['BUCKET_NAME']           = 'denver-epc-docs'
    process.env['AWS_ENDPOINT_URL_S3']   = 'https://fly.storage.tigris.dev'
    process.env['AWS_ACCESS_KEY_ID']     = 'test-access-key-id'
    process.env['AWS_SECRET_ACCESS_KEY'] = 'test-secret-value'
    expect(await presignedHost()).toBe('denver-epc-docs.fly.storage.tigris.dev')
  })
})

describe('an empty variable does not shadow the Fly-provisioned one', () => {
  // docker-compose passes S3_BUCKET / S3_ENDPOINT through as '' when unset.
  it('an empty S3_BUCKET falls through to BUCKET_NAME', async () => {
    process.env['STORAGE_BACKEND']       = 's3'
    process.env['S3_BUCKET']             = ''
    process.env['BUCKET_NAME']           = 'denver-epc-docs'
    process.env['AWS_ACCESS_KEY_ID']     = 'test-access-key-id'
    process.env['AWS_SECRET_ACCESS_KEY'] = 'test-secret-value'
    expect(await presignedHost()).toMatch(/^denver-epc-docs\./)
  })

  it('an empty S3_ENDPOINT falls through to AWS_ENDPOINT_URL_S3', async () => {
    process.env['STORAGE_BACKEND']       = 's3'
    process.env['BUCKET_NAME']           = 'denver-epc-docs'
    process.env['S3_ENDPOINT']           = ''
    process.env['AWS_ENDPOINT_URL_S3']   = 'https://fly.storage.tigris.dev'
    process.env['AWS_ACCESS_KEY_ID']     = 'test-access-key-id'
    process.env['AWS_SECRET_ACCESS_KEY'] = 'test-secret-value'
    expect(await presignedHost()).toBe('denver-epc-docs.fly.storage.tigris.dev')
  })
})

describe('the server resolves the backend at boot, not at first upload', () => {
  // getStorage() is lazy. Unless start() calls it, a misconfigured backend
  // passes the deploy health check and only fails when a user uploads a file.
  it('start() calls getStorage() before it connects to Postgres or listens', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'api', 'server.ts'), 'utf8')
    const body = src.slice(src.indexOf('async function start('))
    // Statement lines only, so a comment that mentions getStorage() can't satisfy it.
    const storageAt = body.search(/^\s*getStorage\(\);?\s*$/m)
    const poolAt    = body.search(/^\s*await initPool\(\)/m)
    const listenAt  = body.search(/^\s*const server = app\.listen\(/m)
    expect(storageAt).toBeGreaterThan(-1)
    expect(poolAt).toBeGreaterThan(-1)
    expect(listenAt).toBeGreaterThan(-1)
    expect(storageAt).toBeLessThan(poolAt)
    expect(storageAt).toBeLessThan(listenAt)
  })
})
