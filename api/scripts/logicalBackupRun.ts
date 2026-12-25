/**
 * Denver Engineering — logical backup RUNNER (pg_dump → object store) — DR G2b
 * ──────────────────────────────────────────────────────────────────────────────
 * Takes a custom-format `pg_dump` of the production database, verifies the
 * archive is well-formed, and uploads it to a backup bucket that is deliberately
 * NOT the application's upload bucket.
 *
 * Usage:
 *   npm run dr:backup                                  # dump + verify + upload
 *   npm run dr:backup -- --no-upload --out=<path>      # dump + verify only
 *
 * Environment (upload runs):
 *   DATABASE_URL                 — direct Neon connection string (the source)
 *   BACKUP_BUCKET                — destination bucket
 *   BACKUP_AWS_ACCESS_KEY_ID     — key pair scoped to that bucket only
 *   BACKUP_AWS_SECRET_ACCESS_KEY
 *   BACKUP_S3_ENDPOINT           — optional; Tigris endpoint. Unset = real AWS S3
 *   BACKUP_S3_REGION             — optional; defaults to 'auto' (Tigris)
 *   PG_BIN_DIR                   — optional; directory holding a pg_dump whose
 *                                  major version is >= the server's. Needed
 *                                  wherever PATH's pg_dump is older than the
 *                                  server (Homebrew installs versioned bins
 *                                  off-PATH; the GitHub runner ships 16).
 *
 * INERT BY DESIGN: with no BACKUP_* variables set this exits 0 after saying so.
 * With SOME of them set it exits 1 — a half-configured backup must fail loudly,
 * never appear to have run.
 *
 * This script never writes to the database and never deletes an object.
 */
import { execFile } from 'node:child_process'
import { createReadStream } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import {
  resolveBackupConfig, backupObjectKey, verifyDumpArchive, checkDumpClientVersion,
  describeMisconfiguration, formatPgFailure,
  type BackupConfig,
} from './logicalBackup'

const execFileAsync = promisify(execFile)

/**
 * Every PostgreSQL binary call goes through here. A bare execFile rejection
 * carries the full argv in its `message`, and argv carries DATABASE_URL — see
 * formatPgFailure. Nothing in this file may call execFileAsync directly.
 */
async function run(
  binName: string,
  args: string[],
  opts?: { maxBuffer?: number },
): Promise<{ stdout: string }> {
  try {
    return await execFileAsync(bin(binName), args, opts ?? {})
  } catch (err) {
    throw formatPgFailure(binName, err)
  }
}

interface Args { noUpload: boolean; outPath: string | null }

function parseArgs(argv: string[]): Args {
  const get = (k: string) => {
    const hit = argv.find(a => a.startsWith(`--${k}=`))
    return hit ? hit.slice(k.length + 3) : null
  }
  return { noUpload: argv.includes('--no-upload'), outPath: get('out') }
}

const bin = (name: string): string => {
  const dir = (process.env['PG_BIN_DIR'] ?? '').trim()
  return dir ? path.join(dir, name) : name
}

function log(msg: string): void {
  console.log(`[dr:backup] ${msg}`)
}

/** Server major version, read over the wire so the client check is real. */
async function serverMajorVersion(databaseUrl: string): Promise<number> {
  // `pg` directly, not ../db/pool: the pool module exits the process at import
  // time when DATABASE_URL_APP is unset, and this script has no app role.
  const { Client } = await import('pg')
  const client = new Client({ connectionString: databaseUrl })
  await client.connect()
  try {
    const res = await client.query<{ v: string }>("SELECT current_setting('server_version_num') AS v")
    return Math.floor(Number(res.rows[0]!.v) / 10000)
  } finally {
    await client.end()
  }
}

async function takeDump(databaseUrl: string, outPath: string): Promise<number> {
  const serverMajor = await serverMajorVersion(databaseUrl)
  const { stdout: versionOut } = await run('pg_dump', ['--version'])
  const versionCheck = checkDumpClientVersion(versionOut, serverMajor)
  if (!versionCheck.ok) throw new Error(versionCheck.reason)
  log(`server is PostgreSQL ${serverMajor}; ${versionOut.trim()}`)

  // The archive is COMPLETE: no --no-owner, no --no-privileges. Those are
  // restore-time filters, and taking them at dump time throws the information
  // away permanently. Measured on this schema: dumping with --no-privileges
  // drops all 964 GRANTs to the app role, and a database restored from such an
  // archive answers `permission denied for table tenants` to the role the
  // request path actually uses — while looking complete by every count CI
  // compares. `npm run db:migrate` cannot repair it either, because
  // schema_migrations restores with all 90 rows and the runner reports
  // "up to date". pg_restore --no-owner (and --no-privileges, where the target
  // cluster has no matching roles) recovers the portability at restore time.
  await run('pg_dump', [
    '--format=custom', '--compress=9',
    `--file=${outPath}`, `--dbname=${databaseUrl}`,
  ], { maxBuffer: 16 * 1024 * 1024 })

  const { size } = await fs.stat(outPath)
  const { stdout: toc } = await run('pg_restore', ['--list', outPath], { maxBuffer: 64 * 1024 * 1024 })
  const verdict = verifyDumpArchive(size, toc)
  if (!verdict.ok) throw new Error(`refusing the archive: ${verdict.reason}`)

  log(`archive verified: ${size} bytes, ${verdict.tableDataEntries} TABLE DATA entries`)
  return size
}

async function upload(config: BackupConfig, filePath: string, sizeBytes: number): Promise<string> {
  const { S3Client, HeadObjectCommand } = await import('@aws-sdk/client-s3')
  const { Upload } = await import('@aws-sdk/lib-storage')

  const client = new S3Client({
    region:   config.region,
    endpoint: config.endpoint,
    credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
  })
  const key = backupObjectKey(new Date())

  await new Upload({
    client,
    params: {
      Bucket: config.bucket,
      Key: key,
      Body: createReadStream(filePath),
      ContentType: 'application/octet-stream',
      // OPS-002: encryption at rest, as every other upload path asks for.
      // Fixed, unlike storage.ts's S3_SSE override: there is one destination here
      // and no reason to let configuration weaken it. Note what this does NOT do —
      // it protects the object on the provider's disks, not against anyone holding
      // the backup key pair. See runbook §8.2.
      ServerSideEncryption: 'AES256',
    },
  }).done()

  // An upload that "succeeded" but stored a different number of bytes is the
  // failure this read-back exists to catch.
  const head = await client.send(new HeadObjectCommand({ Bucket: config.bucket, Key: key }))
  if (head.ContentLength !== sizeBytes) {
    throw new Error(
      `uploaded ${sizeBytes} bytes but the store reports ${head.ContentLength} for ${key} — treat this backup as absent`,
    )
  }
  log(`uploaded and read back: s3://${config.bucket}/${key} (${sizeBytes} bytes)`)
  return key
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))

  if (args.noUpload) {
    const databaseUrl = (process.env['DATABASE_URL'] ?? '').trim()
    if (!databaseUrl) throw new Error('--no-upload still needs DATABASE_URL — there is nothing to dump without it')
    // An explicit --out means the caller wants the file (the CI restore proof
    // reads it back). Without one the dump is a throwaway, and leaving a
    // world-readable copy of every tenant's data in /tmp is not acceptable.
    const keep = args.outPath !== null
    const outPath = args.outPath ?? path.join(os.tmpdir(), 'denver-epc-verify.dump')
    log(`--no-upload: dumping and verifying to ${outPath}, nothing will be uploaded`)
    try {
      await takeDump(databaseUrl, outPath)
      log('dump and verification passed')
      if (keep) {
        log(`WARNING: ${outPath} holds every tenant's data, unencrypted. Delete it when done.`)
      }
    } finally {
      if (!keep) await fs.rm(outPath, { force: true })
    }
    return
  }

  const resolved = resolveBackupConfig(process.env)

  if (resolved.kind === 'inert') {
    log(`skipping: ${resolved.reason}`)
    return
  }

  if (resolved.kind === 'misconfigured') {
    // Names only. Never values — these are credentials.
    throw new Error(describeMisconfiguration(resolved.present, resolved.missing))
  }

  // --out is a --no-upload affordance only; an upload run always stages the
  // dump in a directory it owns, so the cleanup below can remove all of it.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'denver-dr-'))
  const filePath = path.join(dir, 'denver-epc.dump')
  try {
    const size = await takeDump(resolved.config.databaseUrl, filePath)
    await upload(resolved.config, filePath, size)
  } finally {
    // The dump holds every tenant's data; do not leave it on the runner.
    await fs.rm(dir, { recursive: true, force: true })
  }
}

main().catch((err: unknown) => {
  console.error(`[dr:backup] FAILED: ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
})
