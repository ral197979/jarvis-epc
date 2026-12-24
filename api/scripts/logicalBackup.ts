/**
 * Denver Engineering — logical backup helpers (pg_dump) — DR gap G2b
 * ──────────────────────────────────────────────────────────────────────────────
 * Pure, side-effect-free helpers for the logical-backup runner
 * (`logicalBackupRun.ts`). Split out for the same reason as `cxExport.ts`:
 * the decisions worth testing are the configuration gate and the archive
 * verification, neither of which should need a database or an object store.
 *
 * WHY THIS EXISTS: Neon history retention (7 days) is the only recovery source
 * for the database. Loss of the Neon project itself has no recovery path at
 * all — see G2b in docs/DISASTER_RECOVERY_RUNBOOK_FLY_NEON.md §5.
 *
 * WHY A SEPARATE CREDENTIAL: the backup destination deliberately does NOT reuse
 * the application's upload bucket or its AWS_* keys. A credential that can
 * delete the backups is in the blast radius of the application it protects. The
 * BACKUP_* variables below are a distinct bucket and a distinct key pair.
 */

/** Resolved, complete configuration for an upload-bearing backup run. */
export interface BackupConfig {
  bucket: string
  accessKeyId: string
  secretAccessKey: string
  /** S3-compatible endpoint (Tigris). Undefined means real AWS S3. */
  endpoint: string | undefined
  region: string
  /** Direct Neon connection string the dump is taken from. */
  databaseUrl: string
}

export type BackupConfigResult =
  /** Nothing is configured: this installation has not activated G2b yet. */
  | { kind: 'inert'; reason: string }
  /** Something is configured but not enough to run: must fail, never no-op. */
  | { kind: 'misconfigured'; present: string[]; missing: string[] }
  | { kind: 'ready'; config: BackupConfig }

/**
 * Every variable that signals "a backup destination is intended". Presence of
 * ANY of these turns a missing sibling into an error rather than a silent skip
 * — a half-configured backup that quietly does nothing is the failure mode this
 * whole gap is about.
 */
export const BACKUP_DESTINATION_KEYS = [
  'BACKUP_BUCKET',
  'BACKUP_S3_ENDPOINT',
  'BACKUP_S3_REGION',
  'BACKUP_AWS_ACCESS_KEY_ID',
  'BACKUP_AWS_SECRET_ACCESS_KEY',
] as const

/** Destination variables without which an upload cannot be attempted at all. */
const REQUIRED_DESTINATION_KEYS = [
  'BACKUP_BUCKET',
  'BACKUP_AWS_ACCESS_KEY_ID',
  'BACKUP_AWS_SECRET_ACCESS_KEY',
] as const

export const DEFAULT_BACKUP_REGION = 'auto'

type Env = Record<string, string | undefined>

const isSet = (env: Env, key: string): boolean => (env[key] ?? '').trim().length > 0

export function resolveBackupConfig(env: Env): BackupConfigResult {
  const present = BACKUP_DESTINATION_KEYS.filter(k => isSet(env, k))

  if (present.length === 0) {
    return {
      kind: 'inert',
      reason:
        'no BACKUP_* destination is configured — logical backup is not activated ' +
        '(DR gap G2b remains open by design until the owner provisions a bucket)',
    }
  }

  const missing: string[] = REQUIRED_DESTINATION_KEYS.filter(k => !isSet(env, k))
  // The dump source. Only required once a destination exists; `--no-upload`
  // runs check it separately, because they need no destination at all.
  if (!isSet(env, 'DATABASE_URL')) missing.push('DATABASE_URL')

  if (missing.length > 0) return { kind: 'misconfigured', present: [...present], missing }

  return {
    kind: 'ready',
    config: {
      bucket:          env['BACKUP_BUCKET']!.trim(),
      accessKeyId:     env['BACKUP_AWS_ACCESS_KEY_ID']!.trim(),
      secretAccessKey: env['BACKUP_AWS_SECRET_ACCESS_KEY']!,
      endpoint:        isSet(env, 'BACKUP_S3_ENDPOINT') ? env['BACKUP_S3_ENDPOINT']!.trim() : undefined,
      region:          isSet(env, 'BACKUP_S3_REGION') ? env['BACKUP_S3_REGION']!.trim() : DEFAULT_BACKUP_REGION,
      databaseUrl:     env['DATABASE_URL']!.trim(),
    },
  }
}

/**
 * Object key for one dump. Date-partitioned so a lifecycle rule can expire old
 * prefixes, and second-resolution so two runs in the same minute cannot collide
 * (an overwritten backup is a lost backup).
 */
export function backupObjectKey(now: Date): string {
  const iso = now.toISOString()                       // 2026-12-24T03:15:09.123Z
  const [date, time] = iso.split('T') as [string, string]
  const [yyyy, mm, dd] = date.split('-') as [string, string, string]
  const stamp = `${yyyy}${mm}${dd}T${time.slice(0, 8).replace(/:/g, '')}Z`
  return `pg_dump/${yyyy}/${mm}/${dd}/denver-epc-${stamp}.dump`
}

/**
 * Smallest archive we will accept. A custom-format dump of this schema alone —
 * no rows at all — is already several hundred KiB, so this floor only catches
 * truncation and zero-byte writes; the TOC count below is the real check.
 */
export const MIN_ARCHIVE_BYTES = 64 * 1024

/**
 * Floor for `TABLE DATA` entries in the archive's table of contents. pg_dump
 * emits one per table whether or not the table holds rows, so this is a
 * schema-shape assertion: 90 migrations issue 240 distinct CREATE TABLE
 * statements, and the floor sits far below that to tolerate later drops and
 * renames while still catching the real failure — a dump taken against an
 * empty or wrong database, which is indistinguishable from a good one by size.
 */
export const MIN_TABLE_DATA_ENTRIES = 100

/** A check that either passes or explains, in one sentence, why it did not. */
export type Check = { ok: true } | { ok: false; reason: string }

export type ArchiveVerdict =
  | { ok: true; tableDataEntries: number }
  | { ok: false; reason: string }

/** One `pg_restore --list` row: `9148; 0 6654937 TABLE DATA public tenants owner`. */
const TABLE_DATA_ROW = /^\d+;\s+\d+\s+\d+\s+TABLE DATA\s+/

/**
 * Decide whether a finished archive is worth uploading, from its size on disk
 * and the `pg_restore --list` output. Reading the table of contents back is the
 * cheapest proof that the file is a well-formed archive and not a truncated or
 * empty one; it is NOT proof that it restores — that is the round-trip job in
 * CI, and the owner-run drill in the runbook.
 */
export function verifyDumpArchive(sizeBytes: number, restoreListOutput: string): ArchiveVerdict {
  if (sizeBytes < MIN_ARCHIVE_BYTES) {
    return {
      ok: false,
      reason: `archive is ${sizeBytes} bytes, below the ${MIN_ARCHIVE_BYTES}-byte floor — truncated or empty`,
    }
  }

  const tableDataEntries = restoreListOutput
    .split('\n')
    .filter(line => TABLE_DATA_ROW.test(line))
    .length

  if (tableDataEntries < MIN_TABLE_DATA_ENTRIES) {
    return {
      ok: false,
      reason:
        `archive lists ${tableDataEntries} TABLE DATA entries, below the floor of ` +
        `${MIN_TABLE_DATA_ENTRIES} — the dump was probably taken against the wrong or an unmigrated database`,
    }
  }

  return { ok: true, tableDataEntries }
}

/**
 * pg_dump refuses to dump a server newer than itself, and the GitHub runner
 * ships PostgreSQL 16 by default while Neon runs 18 — so an unchecked `pg_dump`
 * on PATH fails every run. Compared on major version only: a newer client
 * dumping an older server is supported and fine.
 */
export function checkDumpClientVersion(clientVersion: string, serverMajor: number): Check {
  const m = /(\d+)/.exec(clientVersion)
  if (!m) return { ok: false, reason: `could not parse pg_dump version from ${JSON.stringify(clientVersion)}` }
  const clientMajor = Number(m[1])
  if (clientMajor < serverMajor) {
    return {
      ok: false,
      reason:
        `pg_dump is major version ${clientMajor} but the server is ${serverMajor}; pg_dump refuses to ` +
        'dump a newer server. Install postgresql-client-' + serverMajor + ', or set PG_BIN_DIR to a matching bin directory.',
    }
  }
  return { ok: true }
}

/**
 * Human-readable account of a half-configured destination. Lives here, rather
 * than in the runner, so a test can assert what it does and does not contain:
 * it names VARIABLES, never values, because every one of them is a credential.
 */
export function describeMisconfiguration(present: string[], missing: string[]): string {
  return (
    `backup destination is partially configured: set [${present.join(', ')}], ` +
    `missing [${missing.join(', ')}]. Refusing to exit cleanly: a backup that ` +
    'silently does not run is worse than one that fails.'
  )
}

/**
 * Turn an execFile rejection into an error that is safe to print.
 *
 * Node builds `Error.message` as `Command failed: <file> <argv joined>`, and
 * pg_dump's argv carries `--dbname=<DATABASE_URL>`. Printing that message — as
 * the runner's top-level catch does — puts the production connection string,
 * password included, into the terminal and the scrollback of whoever ran it.
 * GitHub Actions would mask the secret; a local shell would not, and the
 * runbook recommends `--no-upload` as a pre-migration step run locally.
 *
 * So: stderr and the exit code only. pg_dump's diagnostics are in stderr, which
 * does not repeat argv, so nothing diagnostic is lost.
 */
export function formatPgFailure(binName: string, err: unknown): Error {
  const e = err as { code?: number | string; stderr?: string; signal?: string } | undefined
  const stderr = (e?.stderr ?? '').trim()
  const status =
    e?.signal      ? `killed by ${e.signal}`
    : e?.code !== undefined ? `exited ${e.code}`
    : 'failed'
  return new Error(
    `${binName} ${status}${stderr ? `: ${stderr}` : ' with no diagnostic output'} ` +
    '(argv withheld: it carries DATABASE_URL)',
  )
}
