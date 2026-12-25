/**
 * DR gap G2b — logical backup configuration gate and archive verification.
 *
 * What these pin, and why each one exists:
 *
 *  - The INERT contract. With nothing configured the backup must exit cleanly,
 *    because the gap is open by design until the owner provisions a bucket.
 *  - The anti-inert contract. With SOMETHING configured it must fail. A backup
 *    that silently does not run is worse than one that fails, and "I set the
 *    bucket but forgot the key" is the likeliest way to get there.
 *  - The archive floors. A dump taken against an empty or wrong database is
 *    indistinguishable from a good one by exit code, and nearly so by size.
 *  - The pg_dump version trap. The GitHub runner ships PostgreSQL 16 and Neon
 *    runs 18; pg_dump refuses to dump a newer server, so an unguarded `pg_dump`
 *    on PATH fails every run with a message nobody is watching for.
 *
 * The TOC fixtures below use the real `pg_restore --list` row format, taken
 * from an actual custom-format dump of this schema (239 TABLE DATA entries).
 */
import { describe, it, expect } from 'vitest'
import {
  resolveBackupConfig, backupObjectKey, verifyDumpArchive, checkDumpClientVersion,
  describeMisconfiguration, formatPgFailure,
  MIN_ARCHIVE_BYTES, DEFAULT_BACKUP_REGION,
} from '../scripts/logicalBackup'

const FULL_ENV = {
  BACKUP_BUCKET: 'denver-epc-backups',
  BACKUP_AWS_ACCESS_KEY_ID: 'tid_example',
  BACKUP_AWS_SECRET_ACCESS_KEY: 'tsec_example',
  DATABASE_URL: 'postgres://u@h:5432/db',
}

/** N TOC rows in the exact shape pg_restore emits, plus the comment preamble. */
function toc(tableDataRows: number): string {
  const head = [';', '; Archive created at 2026-12-24 03:15:00 UTC', ';     dbname: denver_epc', ';']
  const rows = Array.from({ length: tableDataRows }, (_, i) =>
    `${9000 + i}; 0 ${6650000 + i} TABLE DATA public table_${i} denver_owner`)
  // Non-data entries must not be counted: only TABLE DATA rows are.
  const noise = ['216; 1259 16456 TABLE public tenants denver_owner', '4; 2615 2200 SCHEMA - public denver_owner']
  return [...head, ...rows, ...noise].join('\n')
}

describe('resolveBackupConfig — the inert contract', () => {
  it('is inert when no BACKUP_* variable is set at all', () => {
    const r = resolveBackupConfig({ DATABASE_URL: 'postgres://u@h:5432/db' })
    expect(r.kind).toBe('inert')
    if (r.kind === 'inert') expect(r.reason).toContain('G2b')
  })

  it('treats a whitespace-only value as unset rather than as configuration', () => {
    expect(resolveBackupConfig({ BACKUP_BUCKET: '   ' }).kind).toBe('inert')
  })
})

describe('resolveBackupConfig — the anti-inert contract', () => {
  it('fails, not skips, when the bucket is set but the credentials are not', () => {
    const r = resolveBackupConfig({ BACKUP_BUCKET: 'denver-epc-backups' })
    expect(r.kind).toBe('misconfigured')
    if (r.kind === 'misconfigured') {
      expect(r.missing).toContain('BACKUP_AWS_ACCESS_KEY_ID')
      expect(r.missing).toContain('BACKUP_AWS_SECRET_ACCESS_KEY')
      expect(r.missing).toContain('DATABASE_URL')
      expect(r.present).toEqual(['BACKUP_BUCKET'])
    }
  })

  it('fails when the credentials are set but the bucket is not', () => {
    const r = resolveBackupConfig({
      BACKUP_AWS_ACCESS_KEY_ID: 'tid_example',
      BACKUP_AWS_SECRET_ACCESS_KEY: 'tsec_example',
      DATABASE_URL: 'postgres://u@h:5432/db',
    })
    expect(r.kind).toBe('misconfigured')
    if (r.kind === 'misconfigured') expect(r.missing).toEqual(['BACKUP_BUCKET'])
  })

  it('fails when a destination exists but there is nothing to dump from', () => {
    const { DATABASE_URL: _drop, ...noSource } = FULL_ENV
    const r = resolveBackupConfig(noSource)
    expect(r.kind).toBe('misconfigured')
    if (r.kind === 'misconfigured') expect(r.missing).toEqual(['DATABASE_URL'])
  })

  it('names the variable and not its value in the message the operator sees', () => {
    // The structure holds key names only, so asserting on it proves nothing.
    // describeMisconfiguration builds what actually gets printed.
    const r = resolveBackupConfig({ BACKUP_BUCKET: 'b', BACKUP_AWS_ACCESS_KEY_ID: 'tid_secret_value' })
    expect(r.kind).toBe('misconfigured')
    if (r.kind === 'misconfigured') {
      const message = describeMisconfiguration(r.present, r.missing)
      expect(message).not.toContain('tid_secret_value')
      expect(message).toContain('BACKUP_AWS_ACCESS_KEY_ID')
      expect(message).toContain('BACKUP_AWS_SECRET_ACCESS_KEY')
      expect(message).toContain('silently does not run is worse')
    }
  })
})

describe('formatPgFailure - the connection string must not reach a log line', () => {
  /**
   * Regression pin. execFile rejects with `Command failed: <file> <argv
   * joined>` - verified against real execFile output - and pg_dump's argv
   * carries `--dbname=<DATABASE_URL>`. The runner's top-level catch prints
   * err.message, so an unwrapped rejection puts the production connection
   * string in the terminal of whoever ran it, which the runbook recommends
   * doing locally before a migration.
   *
   * The fixture below stands in for argv with a marker rather than a real
   * connection string: the property under test is that NOTHING from
   * err.message survives, so a marker proves it without this file carrying a
   * credential-shaped literal of its own.
   */
  const ARGV_MARKER = 'ARGV_THAT_MUST_NOT_BE_PRINTED'
  const argvLeak = {
    message: `Command failed: /usr/lib/postgresql/18/bin/pg_dump --dbname=${ARGV_MARKER}`,
    code: 1,
    stderr: 'pg_dump: error: connection to server failed\n',
  }

  it('withholds argv entirely, rather than trying to scrub it', () => {
    const safe = formatPgFailure('pg_dump', argvLeak)
    expect(safe.message).not.toContain(ARGV_MARKER)
    expect(safe.message).not.toContain('--dbname')
    expect(safe.message).not.toContain('Command failed')
  })

  it('keeps the diagnostic, which is what the operator actually needs', () => {
    const safe = formatPgFailure('pg_dump', argvLeak)
    expect(safe.message).toContain('pg_dump exited 1')
    expect(safe.message).toContain('connection to server failed')
    expect(safe.message).toContain('argv withheld')
  })

  it('still says something useful when the process died silently', () => {
    const safe = formatPgFailure('pg_restore', { code: 2, stderr: '' })
    expect(safe.message).toContain('pg_restore exited 2')
    expect(safe.message).toContain('no diagnostic output')
  })

  it('reports a signal kill rather than inventing an exit code', () => {
    const safe = formatPgFailure('pg_dump', { signal: 'SIGKILL', stderr: '' })
    expect(safe.message).toContain('killed by SIGKILL')
  })
})

describe('resolveBackupConfig — ready', () => {
  it('resolves a complete environment and defaults the Tigris region', () => {
    const r = resolveBackupConfig(FULL_ENV)
    expect(r.kind).toBe('ready')
    if (r.kind === 'ready') {
      expect(r.config.bucket).toBe('denver-epc-backups')
      expect(r.config.region).toBe(DEFAULT_BACKUP_REGION)
      expect(r.config.endpoint).toBeUndefined()
    }
  })

  it('carries an explicit endpoint and region through', () => {
    const r = resolveBackupConfig({
      ...FULL_ENV,
      BACKUP_S3_ENDPOINT: 'https://fly.storage.tigris.dev',
      BACKUP_S3_REGION: 'auto',
    })
    expect(r.kind).toBe('ready')
    if (r.kind === 'ready') expect(r.config.endpoint).toBe('https://fly.storage.tigris.dev')
  })
})

describe('backupObjectKey', () => {
  it('partitions by date so a lifecycle rule can expire whole prefixes', () => {
    expect(backupObjectKey(new Date('2026-12-24T03:15:09.123Z')))
      .toBe('pg_dump/2026/12/24/denver-epc-20261224T031509Z.dump')
  })

  it('distinguishes two runs in the same minute, so neither overwrites the other', () => {
    const a = backupObjectKey(new Date('2026-12-24T03:15:09Z'))
    const b = backupObjectKey(new Date('2026-12-24T03:15:41Z'))
    expect(a).not.toBe(b)
  })
})

describe('verifyDumpArchive', () => {
  it('rejects a truncated archive by size', () => {
    const v = verifyDumpArchive(MIN_ARCHIVE_BYTES - 1, toc(239))
    expect(v.ok).toBe(false)
    if (!v.ok) expect(v.reason).toContain('truncated or empty')
  })

  it('rejects a well-sized archive whose table of contents is nearly empty', () => {
    // The real failure: a dump pointed at the wrong database. Size alone passes.
    const v = verifyDumpArchive(5_000_000, toc(3))
    expect(v.ok).toBe(false)
    if (!v.ok) expect(v.reason).toContain('wrong or an unmigrated database')
  })

  it('accepts this schema’s real shape and counts only TABLE DATA rows', () => {
    const v = verifyDumpArchive(1_051_556, toc(239))
    expect(v.ok).toBe(true)
    if (v.ok) expect(v.tableDataEntries).toBe(239)
  })
})

describe('checkDumpClientVersion', () => {
  it('refuses the runner default (16) against Neon (18) before pg_dump aborts', () => {
    const c = checkDumpClientVersion('pg_dump (PostgreSQL) 16.13 (Homebrew)\n', 18)
    expect(c.ok).toBe(false)
    if (!c.ok) {
      expect(c.reason).toContain('postgresql-client-18')
      expect(c.reason).toContain('PG_BIN_DIR')
    }
  })

  it('accepts a matching client', () => {
    expect(checkDumpClientVersion('pg_dump (PostgreSQL) 18.4 (Homebrew)\n', 18).ok).toBe(true)
  })

  it('accepts a newer client, which PostgreSQL supports', () => {
    expect(checkDumpClientVersion('pg_dump (PostgreSQL) 19.0\n', 18).ok).toBe(true)
  })

  it('refuses an unparseable version rather than guessing', () => {
    expect(checkDumpClientVersion('command not found', 18).ok).toBe(false)
  })
})
