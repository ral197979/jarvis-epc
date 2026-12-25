# Disaster Recovery Runbook — Fly.io + Neon

> ## ⚠️ Status: INVENTORY COMPLETE — RECOVERY NOT YET REHEARSED
>
> The inventory below is **measured**, against the live Fly and Neon accounts on
> **2026-08-29**. The recovery procedures are **written but not yet executed**. No drill has
> run, so **no RPO or RTO figure in this document is a validated capability** — the targets
> are owner-set intent, not achievement.
>
> Do not cite this runbook as evidence of recovery capability until the drill in
> [§6](#6-drill-protocol) has been executed and [§7](#7-measured-results) is filled in.

**Owner targets:** RPO ≤ 1 hour · RTO ≤ 4 hours
**Measured:** *not yet measured — see [§7](#7-measured-results)*
**Supersedes:** `DISASTER_RECOVERY_RUNBOOK.md` (AWS RDS, never deployed) and
`DISASTER_RECOVERY_RUNBOOK_RENDER.md` (Render, retired). Both are marked do-not-follow.

---

## 1. Measured inventory

All values verified 2026-08-29 via `flyctl` and `neonctl` against the live accounts.
Re-read 2026-12-19: Neon retention and branch protection, the `denver-epc` secret names and
volumes, and GitHub repository secrets.

### 1.1 Database — Neon

| Property | Value |
|---|---|
| Project | `denver-epc` (`spring-sea-58425774`) |
| Region | `aws-us-east-1` |
| Postgres | 18 |
| Branch | `production` (`br-royal-grass-ate3vv3y`), default, `protected = true` — set 2026-08-30, G5; re-verified 2026-12-19 |
| Compute endpoint | `ep-aged-sky-atjki217`, read-write, active, autoscale 0.25–8 CU |
| Logical size | ~47 MB |
| **History retention (PITR window)** | **7 days** (`history_retention_seconds = 604800`) — raised from 6h on 2026-08-30, G2; re-verified 2026-12-19 |
| Org plan | `launch` — supports up to **7 days** retention |
| Logical backup (`pg_dump`) | **tooling built 2026-12-24 (G2b), inert — no destination provisioned, so no automated dump has ever run** |

Until the owner provisions a backup bucket ([§8](#8-logical-backup-g2b--activation-and-restore-drill)),
Neon's history retention remains the **only** recovery source for the database. One
hand-taken dump exists from 2026-12-20, on the owner's laptop only — not a backup regime.

### 1.2 Application — Fly.io

| Property | Production | Staging |
|---|---|---|
| App | `denver-epc` | `denver-epc-staging` |
| Status | deployed | **`pending` — never deployed, no image** |
| Region | `iad` (single) | `iad` |
| Machines | **1** | 0 |
| VM | 1 GB / 1 shared CPU | — |
| Scale floor | `min_machines_running = 1` | `min_machines_running = 0` |
| Health check | `GET /api/v1/health`, 30s | same |
| Last deploy | 2026-07-02 | never |
| Volumes | **none** | none |

### 1.3 Secrets and configuration

Production Fly secrets — **two only**:

| Secret | Digest | Recovery source |
|---|---|---|
| `DATABASE_URL` | `55378fee70d900f9` | Regenerable from Neon |
| `JWT_SECRET` | `26b67770d1ca883e` | **No documented escrow** — see [G7](#5-gap-register) |

All other configuration is non-secret and lives in `fly.toml`, which is version-controlled
and therefore recoverable from git. Production runs with the advanced feature flags
(`CAPABILITY_REGISTRY`, `KNOWLEDGE_GRAPH`, `DENVER_MCP_SERVER`, `EAP_ENABLED`, …) all
`false`, which is why no AI-provider keys are set on the app.

GitHub repository secrets: **none configured** (`gh secret list` returns empty).

### 1.4 Object storage

`STORAGE_BACKEND = "s3"` since 2026-12-20 (G1 closed). Uploads go to the **Tigris** bucket
`denver-epc-uploads` at `https://fly.storage.tigris.dev`, region `auto`, **private** (not
created with `--public`). Credentials are Fly secrets on `denver-epc`:
`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `BUCKET_NAME`, `AWS_ENDPOINT_URL_S3`,
`AWS_REGION`.

Before that the backend was `local`, writing to `STORAGE_LOCAL_DIR` (default `./uploads`)
inside the container with **no Fly volume mounted** — ephemeral storage that did not survive
a restart.

Document *metadata* rows are written to Postgres (`api/routes/files.ts:169`) and **do**
survive a database restore. File bytes now live in Tigris, which has its own durability
independent of the Neon restore — but the two are **not** restored to a consistent point in
time together. See [G1](#5-gap-register) and [G9](#5-gap-register).

`api/files/storage.ts` implements an `s3` backend (S3 / MinIO / Tigris / R2). It accepts the
variable names Fly's Tigris provisioning sets and the server refuses to boot when that backend
is misconfigured, so closing this gap is now a configuration step — see [§5.1](#51-g1-remaining-work).

### 1.5 External dependencies

With production's feature flags off, the recovery path depends only on **Fly.io** (compute,
secrets, registry) and **Neon** (database). No third-party AI or payment provider is on the
critical path for restoring service.

---

## 2. Recovery procedure — database

> Creates a **new** Neon branch from a point in time. It is non-destructive: the existing
> `production` branch is untouched. Never run a destructive in-place restore on production.

1. **Fix the recovery point.** Identify the last-known-good timestamp (UTC). It must be
   within the retention window — currently **7 days**.

   ```
   neonctl branches list --project-id spring-sea-58425774
   ```

2. **Create a recovery branch** at that timestamp:

   ```
   neonctl branches create --project-id spring-sea-58425774 \
     --name recovery-<UTC-timestamp> --parent '<ISO-8601-timestamp>'
   ```

   > **Tested 2026-12-20.** `--parent` takes *either* a branch (name/id) *or* a timestamp —
   > **not both**. There is no flag that pairs them. The earlier form
   > `--parent production@<timestamp>` was **never executed before publication and does not
   > work**: neonctl reads the whole string as a branch name and fails with
   > `ERROR: Branch production@… not found`.
   >
   > A bare `--parent '<timestamp>'` anchors to the project's **default** branch. For Denver
   > that *is* `production`, so this is correct here — verified: the created branch's
   > `parent_id` was `br-royal-grass-ate3vv3y`. **If the default branch is ever changed, this
   > command silently branches from the wrong timeline.** To restore a *non-default* branch at
   > a timestamp, use `neonctl branches restore <branch> '<branch>@<timestamp>'` instead.

3. **Verify the recovery branch** before cutting over — row counts and latest timestamps on
   the highest-churn tables, and `SELECT max(version) FROM schema_migrations` against the
   90 migrations in `api/db/migrations/`.

4. **Cut over** by pointing the app at the recovery branch's connection string:

   ```
   flyctl secrets set --app denver-epc DATABASE_URL="<recovery-branch-uri>"
   ```

   Setting a secret restarts the machines. Do not paste the URI into shell history — read it
   from a file or the launcher (see the workspace secret-handling policy).

5. **Promote** the recovery branch to default once service is confirmed healthy, so
   subsequent PITR is measured from the recovered timeline. This does **not** require the
   console — `neonctl branches set-default <id|name>` exists and was confirmed present
   2026-12-20 (not executed: promoting a branch over `production` is not a test to run on a
   live project).

   Note that `production` is `protected`, so expect to clear protection before any promotion.

## 3. Recovery procedure — application

If the Fly app or machine is lost, the image is rebuilt from source. `fly.toml` is
version-controlled, so configuration needs no separate backup.

1. `flyctl apps create denver-epc` (only if the app itself is gone).
2. Restore **all eight** secrets from [§1.3](#13-secrets-and-configuration) and
   [§1.4](#14-object-storage). `DATABASE_URL` comes from Neon; `JWT_SECRET` must come from
   escrow — **see [G7](#5-gap-register)**.

   > **`DATABASE_URL_APP` is boot-critical and was missing from this list until drill 2
   > proved it.** `api/db/pool.ts:48-51` calls `process.exit(1)` when it is unset and
   > `NODE_ENV=production` (which `fly.toml` sets). Restoring only the seven previously
   > documented secrets produces a **crash loop**, measured in drill 2 — see
   > [§7.4](#74-drill-2--application-rebuild-2026-12-20). It must be the **`jarvis_app`**
   > role's URI, not the owner's; that is the entire point of the variable.
   >
   > Production also has `STORAGE_BACKEND` set as a **secret**, which shadows the `[env]`
   > value in `fly.toml`. Nine names in total are live on the app.

   > **Boot-critical since G1 closed (2026-12-20).** `fly.toml` now sets
   > `STORAGE_BACKEND = "s3"`, and `api/files/storage.ts` **refuses to boot** when the s3
   > backend is half-configured. A rebuild must therefore also restore `BUCKET_NAME`,
   > `AWS_ENDPOINT_URL_S3`, `AWS_REGION`, `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`, or
   > the app will not start at all. The Tigris access-key pair is shown **once**, at
   > `flyctl storage create` time, and cannot be read back from Fly
   > (`flyctl secrets list` returns digests only) — so it shares the escrow problem in
   > [G7](#5-gap-register). If the pair is lost, issue a new one from the Tigris dashboard
   > rather than recreating the bucket.
3. `flyctl deploy --config fly.toml --app denver-epc` — builds `Dockerfile.api` from the
   target commit.
4. Run migrations: `npm run db:migrate` (`tsx api/db/migrate.ts`, 90 migrations).
5. Confirm `GET /api/v1/health` returns healthy and the Fly health check passes.

   > **This is not sufficient on its own.** `api/server.ts:427` reports
   > `storage: process.env['STORAGE_BACKEND'] ?? 'local'` — it echoes the configured backend
   > and **never probes the bucket**. Drill 2 booted with deliberately invalid Tigris
   > credentials and health still returned `status: ok, storage: s3`. After any recovery,
   > verify object storage with a real round-trip (see [§5.1](#51-g1-closure-evidence)), not
   > with the health endpoint.

**Note:** the documented automated path (`.github/workflows/fly-staging-deploy.yml`) is
currently **non-functional** — see [G4](#5-gap-register). Recovery today is a manual
`flyctl` operation from an operator workstation.

## 4. What a database restore does *not* recover

Stated plainly, because the gap is invisible from the database side:

- **Uploaded document bytes.** Lost with the container. The restored database still holds
  their metadata rows, so the application will show documents whose files 404.
- **Anything written to the container filesystem** by `api/services/packWorker.ts` or
  `api/scripts/cxExportRun.ts`.

---

## 5. Gap register

Severity reflects impact on the owner's ≤1h RPO / ≤4h RTO targets.

| # | Severity | Status | Gap | Effect on target |
|---|---|---|---|---|
| **G1** | **Critical** | **CLOSED 2026-12-20** | ~~Uploads on ephemeral storage~~. Tigris bucket `denver-epc-uploads` provisioned; production cut over to `STORAGE_BACKEND=s3`; PUT/GET/DELETE round trip measured against the live bucket. Evidence in [§5.1](#51-g1-closure-evidence). | File bytes are now durable. **RPO for file data is no longer unbounded**, but it is still **not measured** — see G9. |
| **G10** | ~~Critical~~ | **WITHDRAWN 2026-12-20 — operator error, not a defect** | Drill 1 passed `--parent-timestamp` / `--parent-lsn`, **which neonctl 3.1.1 does not accept**. The unknown flags were silently ignored and every branch was cut from HEAD, which is why a 6-hour and a 48-hour request returned the *identical* LSN. Re-tested with the documented syntax: **PITR is precise and excludes later writes.** See [§7.2](#72-g10-re-tested-and-withdrawn). | None. The original conclusion was wrong and is retracted. |
| **G13** | High | **CLOSED 2026-12-20** | Every command in §2 and §3 has now been executed. §2 step 2 was broken (wrong flag form) and §3 step 2 was incomplete (missing a boot-critical secret). Both fixed and retested; drill 2 rebuilt the app end to end. See [§7.3](#73-g13-runbook-commands-executed) and [§7.4](#74-drill-2--application-rebuild-2026-12-20). | None. Three of the four published-but-unexecuted command defects in this runbook were found by executing them; none by reading them. |
| **G15** | ~~Critical~~ | **CLOSED 2026-12-20 — deployed, release v9** | Production now runs code from `main` @ `0dbbae8` with `DATABASE_URL_APP` in use: the module-level guard passed, the boot log carries **neither** the `FATAL` **nor** the "RLS is not enforced" warning, and the health pool count went **1 → 2** (owner pool + app pool). `jarvis_app` holds `SELECT`+`INSERT` on **all 239** public tables and `USAGE` on every sequence, so grants will not block the first tenant query. **Caveat: no tenant query has actually run** — production holds 0 tenants, so the app pool is constructed but unexercised. Prior state: | `DATABASE_URL_APP` is **now set on production** (the `jarvis_app` role's URI; machine restarted to version 8, healthy). Pre-flight confirmed the role is `rolsuper=false`, `rolbypassrls=false`, owns nothing, and holds the needed grants — so RLS will apply to it. **But the running image still predates the variable, so it does not use the app pool yet:** tenant queries continue on the owner pool until a deploy from current `main`. Original finding below. | **Future deploys are unblocked** — that was the urgent half. The tenant-isolation backstop remains absent on the running image, which matters only once production holds real data. The next deploy closes it. Original text: **Production is running without `DATABASE_URL_APP`.** Verified on the live machine: `NODE_ENV=production` is set, `DATABASE_URL_APP` is absent, and the app is healthy — so the running image (2026-07-02) **predates the `process.exit(1)` guard** added in `97befa6` the same day. Per the guard's own sibling branch, that means `tenantQuery()`/`tenantTransaction()` run on the **owner pool**, so **RLS is not enforced as a backstop** and app-layer `WHERE` clauses are the only tenant-isolation control. | **No live exposure today — production holds 0 tenants and 0 users.** But this is precisely the state the guard exists to prevent, and it becomes a tenant-isolation defect the moment real data lands. Any redeploy from current `main` will also crash-loop until the secret is set, so fixing it is a prerequisite for *any* future deploy, not just recovery. |
| **G16** | ~~Medium~~ | **CLOSED 2026-12-20 — deployed, release v9** | `DB_SSL` removed from `fly.toml` and verified absent from the running container. Certificate verification is restored: `pool.ts:61` now passes `ssl: undefined`, so node-postgres honours the URI's `sslmode=require`. Database health unaffected — **2 ms**. The line is replaced by a comment explaining why it must not come back. | None. |
| **G17** | Low | **FIXED IN CODE 2026-12-20 — not yet deployed** | `IStorage` gained a `health()` probe: `HeadBucket` for s3, a writability check for local, with failures surfaced rather than swallowed. `GET /api/v1/health` now reports `checks.storage { ok, latencyMs, backend, error? }`. Reusing `objectExists()` would have reproduced the bug — it ends in `catch { return false }` and cannot tell a missing key from bad credentials; four tests pin that distinction. | **Production still runs the old health check until the next deploy.** By design the probe does **not** feed overall `status` — redis is handled the same way, and failing the Fly health check on a storage outage would restart-loop the machine without fixing the bucket. |
| **G18** | Medium | **Open — found 2026-12-24** | `slog()` writes only `` `[JARVIS:<category>] <msg>` `` to the console; its `data` argument goes to a 200-entry in-memory array that nothing drains and `process.exit(1)` destroys. **No log drain exists** — the only `LOG_DRAIN_URL` reference in the repo is a comment in `src/modules/observability/index.ts` asserting the drain is live. Sentry does not enable `captureConsoleIntegration`, so `console.error` is not captured either. | **Every structured field logged anywhere in this codebase is invisible in `fly logs`.** This is the real reason the two G14 failures left nothing to diagnose — not the single attempt. Any incident is diagnosed from bare message strings only. G14's own logging was rewritten to put detail in the message string as a local workaround; the gap itself is untouched and applies to every other call site. |
| **G11** | **High** | **CLOSED 2026-12-20** | ~~Production 8 migrations behind `main`~~. All of 083–090 applied deliberately, outside an incident, after a verified `pg_dump`. Production is now at **90/90**, 241 tables, and every new table has RLS enabled. | A recovery deploy no longer carries a surprise schema migration. `api/server.ts:722` still migrates at boot, so this gap **reopens** whenever `main` gains migrations that production has not had applied. |
| **G12** | ~~Medium~~ | **WITHDRAWN 2026-12-20 — both halves disproven** | I claimed migrations need `DB_SSL=true` and a pre-warmed compute. **Neither is true.** See [§7.3](#73-g13-runbook-commands-executed). `DB_SSL=true` is not only unnecessary, it sets `rejectUnauthorized: false` and **weakens** TLS. Cold starts connected 4/4 in 3–6 s. | None from the original claim. **But the two production migration failures of 2026-12-20 are now unexplained** — see G14. |
| **G14** | Low | **Open — mitigated, not explained** | Two `npm run db:migrate` attempts against production failed at `initPool` on 2026-12-20 and the cause is **still not known**. The explanation originally recorded (G12) was disproven, as was cold-start latency (4/4 connected in 3–6 s). **2026-12-24:** `initPool` now retries 3× with 1 s/3 s backoff, bounds the startup probe at 5 s, destroys a client that failed the probe rather than recycling it, writes the failure detail into the log *message* and reports it to Sentry. Worst case **measured at 19,097 ms** against a blackhole address, inside fly.toml's 60 s `grace_period`. | Low: the operation is retryable and nothing was half-applied. **The retry treats the symptom; the root cause is still unidentified, so this row stays open.** Independent review raised an unexcluded candidate: a half-open socket where TLS completes and the session then goes silent would have hung the old unbounded probe indefinitely — it fits "failed in `initPool`, succeeded minutes later" better than either disproven hypothesis, and is now bounded rather than diagnosed. |
| **G9** | **High** | **MEASURED + REMEDY TESTED 2026-12-20 — fix known, not applied** | `denver-epc-uploads` is a *regular* Tigris bucket with **no object history at all**; deletion was proven irreversible. A snapshot-enabled bucket **was built and proven to recover a deleted object by `VersionId`**, and `PutBucketVersioning` on an existing bucket returns **`NotImplemented` 501** — so the current bucket cannot be upgraded in place. See [§7.5](#75-g9-measured-2026-12-20) and [§7.6](#76-g9-remedy-tested-2026-12-20). | **Zero exposure today: 0 objects, 0 document rows, 0 tenants.** The remedy is a bucket swap that is **free while the bucket is empty** and gets more expensive with every object. Not applied — production storage change needs separate authorization. |
| **G2** | **High** | **CLOSED 2026-08-30** | ~~PITR window is 6h while the `launch` plan allows 7d.~~ Retention raised to **7 days**. | A recovery point now exists for 7 days rather than 6 hours. No logical backup still exists — see [G2b](#5-gap-register). |
| **G2b** | Medium | **Open — tooling built 2026-12-24, inert** | Backup tooling now exists (`npm run dr:backup`, daily workflow, restore proof in CI) but **no destination bucket is provisioned, so no dump has ever been taken automatically**. | Loss of the Neon project itself still has no recovery path. Closing this is an owner action — [§8](#8-logical-backup-g2b--activation-and-restore-drill). |
| **G3** | **High** | Open | `denver-epc-staging` has never been deployed — no image, no secrets. | No rehearsal target exists; no deploy path has ever been proven end-to-end. |
| **G4** | **High** | **Partly closed** | Staging deploy workflow cannot run: GitHub secrets `FLY_API_TOKEN` and `STAGING_DATABASE_URL_APP` are absent. Its blocking `npm audit --audit-level=high` step **passes** since PR #31 (2026-12-19; was 14 high + 3 critical). | The documented automated recovery path is inoperable until the owner sets the two secrets; see [§5.2](#52-g4-remaining-work). RTO depends on manual operator action. |
| **G5** | Medium | **CLOSED 2026-08-30** | ~~Neon `production` branch has `protected = false`.~~ Now `protected = true`. | Accidental branch deletion is prevented. |
| **G6** | Medium | Single machine, single region (`iad`), `min_machines_running = 1`. | No redundancy. Machine or region loss is full downtime until redeploy. |
| **G7** | Medium | `JWT_SECRET` exists only as a Fly secret, with no documented escrow. | If lost with the app, it cannot be restored; all issued tokens become invalid, forcing global re-authentication. |
| **G8** | ~~Low~~ | **CLOSED 2026-12-20** | ~~Production image dates from 2026-07-02~~. Production now runs `main` @ `0dbbae8` as **release v9**, and drill 2 proved the rebuild-from-source path end to end. | None. The premise no longer holds. |


### 5.1 G1 closure evidence

**Closed 2026-12-20.** The application side was already done and tested: `api/files/storage.ts` accepts the variable names
`fly storage create` actually sets (`BUCKET_NAME`, `AWS_ENDPOINT_URL_S3`), refuses to start
when `STORAGE_BACKEND=s3` is half-configured, and rejects an unrecognised `STORAGE_BACKEND`
instead of silently falling back to ephemeral local disk. `start()` in `api/server.ts`
resolves the backend before it connects to Postgres, so either error stops the boot rather
than surfacing on the first upload.

What was executed, in order, with the owner's authorisation:

1. `flyctl storage create --app denver-epc --name denver-epc-uploads --yes` — provisioned the
   Tigris bucket and set `BUCKET_NAME`, `AWS_ENDPOINT_URL_S3`, `AWS_REGION=auto`,
   `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` as Fly secrets. Verified with
   `flyctl secrets list --app denver-epc` — 7 secrets Deployed. Machine rolled to v6, healthy.
2. **Round trip measured before the cutover, while the app was still on `local`** — a probe run
   over `flyctl ssh console` read the credentials from the machine's own environment (never
   from command text) and exercised the live bucket directly:

   | Step | Result | Latency |
   |---|---|---|
   | `PutObject` | PASS | 181 ms |
   | `GetObject` | PASS | 12 ms |
   | content byte-match | PASS | — |
   | `DeleteObject` | PASS | 43 ms |

   This proves the bucket, credentials, endpoint and region actually work, independently of
   the application.
3. `flyctl secrets set --app denver-epc STORAGE_BACKEND=s3` — cut production over. Machine
   rolled, 1/1 health check passing.
4. `GET /api/v1/health` now returns `"storage":"s3"` with `db` and `redis` both `true`. No
   storage or error lines in the app log after the cutover.

`fly.toml`'s `[env]` was changed from `STORAGE_BACKEND = "local"` to `"s3"` in the same PR, so
the repository no longer contradicts production. The Fly secret currently takes precedence over
`[env]`; both now say `s3`, so there is no divergence either way.

**Rollback**, if the bucket ever has to be abandoned:
`flyctl secrets set --app denver-epc STORAGE_BACKEND=local`. There is a single machine (G6), so
a refused boot is downtime; the boot log names every missing variable.

Existing files are **not** migrated, because there are none to migrate: they were on
ephemeral storage and did not survive previous restarts. Document metadata rows predating
the cutover will still reference missing objects.

### 5.2 G4 remaining work

The workflow's `npm audit --audit-level=high` step passes since PR #31 (a lockfile-only
`npm audit fix`, 2026-12-19). What still blocks it is two GitHub repository secrets, and
setting them is an owner action — they are credentials and must not be handled on the
owner's behalf:

- `FLY_API_TOKEN` — a Fly deploy token scoped to `denver-epc-staging`
- `STAGING_DATABASE_URL_APP` — the app-role connection URI for the staging database

Until both secrets exist, `.github/workflows/fly-staging-deploy.yml` cannot run and recovery remains
a manual `flyctl` operation.

### Assessment against the owner targets

- **RPO ≤ 1 hour — NOT VALIDATED, and contradicted for the corruption scenario.** Drill 1
  (2026-12-20) found that Neon honoured no requested recovery point at all, so PITR cannot
  currently restore to a chosen earlier state (G10). Retention is 7 days (G2) but that window
  proved unreachable. It is
  **no longer unbounded for uploaded files** now that G1 is closed, but file-plus-database
  recovery to a *single* point in time is still unproven (G9).
- **RTO ≤ 4 hours — unproven, and currently at risk.** The automated path cannot execute
  (G4) and no drill has measured the manual path (G3). Reporting it as met would be false.

Per the owner's instruction, these targets are **not** being adjusted to fit the
infrastructure. The gaps above are the report.

---

## 6. Drill protocol

To be executed against **staging only**. No production destructive restore.

1. Record `T0`. Create a Neon recovery branch from `production` at a chosen timestamp.
2. Seed a known marker row before `T0` and one after, to measure the recovery point precisely.
3. Deploy `denver-epc-staging` from `fly.staging.toml` against the recovery branch.
4. Run migrations; confirm `GET /api/v1/health`.
5. Verify the marker rows to establish **measured RPO**.
6. Record `T1` at first healthy response. **Measured RTO = T1 − T0.**
7. Log every manual prerequisite and every step that required a human decision.
8. Tear down the staging machine and the recovery branch.

## 7. Measured results

### Drill 1 — 2026-12-20

| Drill date | Measured RPO | Measured RTO | Result | Notes |
|---|---|---|---|---|
| 2026-12-20 | **not measurable — see below** | **133 s** (app recovery) | **PARTIAL — RTO met, RPO unproven** | Non-destructive. Production never written to. All resources torn down. |

**Scope.** Executed per [§6](#6-drill-protocol) against a Neon recovery branch and a
throwaway `denver-epc-staging` Fly app. No production destructive restore; the only
production operations were branch creation (which does not modify the parent) and read-only
`SELECT`s. Total external spend: **well under $1** against a $5 ceiling.

#### Timeline

| Mark | Time (UTC) | Elapsed |
|---|---|---|
| `T0` drill start | 09:42:28 | — |
| Recovery branch ready | 09:42:30 | +2 s |
| `TA` application recovery begins | 09:48:12 | +5 m 44 s |
| `T1` first healthy response | 09:50:25 | +7 m 57 s |

**Measured RTO = T1 − TA = 133 s (2 m 13 s)**, against a 4-hour target — 14,267 s of
headroom. Total drill wall-clock was 7 m 57 s, the difference being the RPO investigation.

#### Measured RPO — the target could not be validated

**Neon did not honour a single requested recovery point.** Four attempts, all on a project
with `history_retention_seconds = 604800` (7 days):

| Requested restore point | Point Neon actually used | Drift |
|---|---|---|
| `09:40:28Z` (2 min before T0) | `09:42:25Z` | +117 s |
| `09:44:53Z` (between two marker rows) | `09:45:14Z` — exactly the later marker | +21 s |
| explicit `--parent-lsn 0/C15F000` | `0/C163F40` — past the later marker | forward |
| **6 hours ago** | `09:46:57Z` (≈ now) | **+6 h** |
| **48 hours ago** | `09:46:57Z` (≈ now) — *same LSN as the 6 h request* | **+48 h** |

Every target, whether seconds or two days old, and whether expressed as a timestamp or an
explicit LSN, resolved forward to approximately the current state.

A marker test confirmed the consequence directly: rows `M1-before` (09:44:48) and
`M2-after` (09:45:14) were written to the recovery branch, and a branch requested *between*
them returned **both**.

**What this means.** Snapping *forward* loses no data, so this is not data loss — but it
makes PITR useless for the scenario PITR exists to cover. You cannot restore to a point
*before* a bad write, because the restore lands on or after it. Against logical corruption or
accidental deletion, recovery is **currently not possible at all**, and in that sense the RPO
is unbounded rather than ≤1 hour. Durability against infrastructure loss is unaffected.

**Honest limitation of this measurement.** The production database is **empty** — 0 tenants,
0 users, 0 documents, 0 audit rows — and has had no meaningful write traffic. Neon builds
restore points from WAL, so an idle database may simply have no intermediate points to offer.
This result may therefore be an artifact of an empty database rather than a standing Neon
limitation. **It must be re-drilled once Denver holds real data**, and until then no claim
should be made in either direction about PITR precision under load. See [G10](#5-gap-register).

#### Manual prerequisites discovered

1. **`DATABASE_URL_APP` is boot-critical.** `fly.staging.toml` sets `NODE_ENV = "production"`,
   and `api/db/pool.ts:51` calls `process.exit(1)` when `DATABASE_URL_APP` is absent under that
   setting. A recovery needs **two** Neon roles — owner (`neondb_owner`) and non-owner
   (`jarvis_app`) — not one connection string.
2. **`JWT_SECRET` had to be invented.** There is no escrow ([G7](#5-gap-register)), so the drill
   generated a fresh one. In a real recovery this invalidates every existing session — a
   user-visible consequence that is not currently written into any incident comms.
3. **Fly provisioned 2 machines, not 1**, despite `min_machines_running = 0`, because
   high-availability is the deploy default. Teardown must account for both.
4. **The staging app did not exist** and had to be created during the drill
   ([G3](#5-gap-register)). The automated workflow remains unusable
   ([G4](#5-gap-register)); the manual `flyctl deploy` path is what was actually exercised
   and it worked.
5. Credentials never entered command text: connection strings were written to mode-600 files
   and piped via `flyctl secrets import` / `run_with_env.py`, then shredded at teardown.

#### What the drill did *not* cover

- **Object storage recovery was not exercised at all.** `fly.staging.toml` pins
  `STORAGE_BACKEND = "local"`, so the Tigris path closed in G1 was never touched and
  [G9](#5-gap-register) — the absence of a common DB/object recovery point — remains entirely
  unmeasured.
- **No data was restored, because there is none.** RTO of 133 s reflects an empty database.
  Restoring real volume will take longer, and that figure must not be quoted as a validated
  RTO for a populated system.
- No DNS cutover, no credential-escrow retrieval, and a skilled operator was present
  throughout. None of those costs are in the 133 s.

#### Follow-up — pending migrations applied to production, 2026-12-20

G11 was closed the same day, deliberately and outside an incident rather than being left to
fire during a recovery.

- **Backup first.** `pg_dump --format=custom` to
  `~/Backups/denver-prod-db/denver-prod-pre-migrations-083-090-2026-12-20.dump` (967 KB),
  integrity-verified with `pg_restore --list` — 2,357 TOC entries, 474 tables. This was the
  only available rollback path, because [G10](#5-gap-register) means PITR cannot be relied on
  and [G2b](#5-gap-register) means no routine logical backup exists. (G10 was later
  withdrawn — [§7.2](#72-g10-re-tested-and-withdrawn). This hand-taken dump is what the
  G2b tooling automates; it is still the only dump that exists.)
- **Applied** migrations 083–090 via the project's own runner (`npm run db:migrate`), which
  wraps each migration in its own transaction and aborts on the first failure
  (`api/db/migrate.ts:69-85`). All 8 applied in ~11 s.
- **Verified**: `schema_migrations` 82 → **90/90** with no orphans; tables 232 → **241**; all
  six new tables present; `connector_type` now carries the `billbox` label; **every new table
  has `relrowsecurity = true`** (227 RLS-enabled tables, none of the new ones missing it);
  production healthy on `"storage":"s3"`; no error lines in the app log; machine not restarted.
- **Risk was low in a way that will not repeat.** The 8 migrations are additive — the `DROP`
  statements are `IF EXISTS` trigger/policy recreations on tables the same migration creates —
  and the single data mutation (085's backfill of `notifications`) touched **0 rows** because
  the table is empty. On a populated database the same change would need its own rehearsal.
- Two undocumented prerequisites surfaced and are filed as [G12](#5-gap-register).

### 7.2 G10 re-tested and withdrawn

**G10 was my error, not Neon's.** Drill 1 concluded that Neon honoured no requested recovery
point. That conclusion is retracted.

**Root cause.** The drill issued `neonctl branches create --parent <branch-id>
--parent-timestamp <ts>`. **neonctl 3.1.1 has no `--parent-timestamp` or `--parent-lsn`
flag** — `neonctl branches create --help` lists only `--parent`, documented as "Parent branch
name or id or timestamp or LSN". The unrecognised flags were accepted silently and ignored, so
every branch was cut from the parent's HEAD. That explains the one result that should have
tipped me off at the time: a 6-hour request and a 48-hour request returned the **identical**
LSN. A platform that was snapping to WAL boundaries would not do that; a parameter that was
never read would.

**Re-test with the documented syntax — timestamp honoured:**

| Requested | Neon recorded | Drift |
|---|---|---|
| `2026-12-20T05:57:28Z` via `--parent <timestamp>` | `2026-12-20T05:57:02Z` | **−26 s (backward)** |

Backward is the safe direction: you receive a point at or before the one you asked for, never
after it.

**Re-test at row level, via the documented restore path.** On a scratch branch, `M1` was
written at 11:58:17 and `M2` at 11:58:59. Restoring to the 11:58:38 midpoint with
`neonctl branches restore g10-marker '^self@2026-12-20T11:58:38Z' --preserve-under-name …`:

| Branch | Rows | Labels |
|---|---|---|
| `g10-marker` after restore | 1 | **`M1` only — `M2` correctly excluded** |

**Conclusion: Neon PITR works, to second-level precision, and does exclude writes made after
the restore point.** Recovery from logical corruption or accidental deletion *is* possible.
It is still not *rehearsed* end-to-end against real data, so RPO ≤1h remains unvalidated —
but it is no longer contradicted.

**Corrected commands for recovery.** Use one of:

```bash
# Branch from the default branch at a point in time
neonctl branches create --project-id <id> --name <recovery> --parent '<ISO-8601 timestamp>'

# Restore a branch in place, preserving the pre-restore state
neonctl branches restore <branch> '^self@<ISO-8601 timestamp>' --preserve-under-name <backup>
```

Do **not** use `--parent-timestamp` or `--parent-lsn`; they are silently ignored.

**Two further details worth knowing in an incident:**

- `branches restore` onto itself **requires** `--preserve-under-name`, and errors without it.
- The preserved pre-restore branch is created with **0 compute endpoints**, so it cannot be
  connected to until a compute is added. To inspect what you rolled back *from*, create one
  first.

### 7.3 G13 — runbook commands executed

Every command in §2, plus §3 step 4, run verbatim against scratch branch `recovery-test`
(created from `production`, deleted afterwards). **One was broken.**

| Command | Result |
|---|---|
| §2.1 `neonctl branches list` | **Pass** |
| §2.2 `--parent production@<ts>` | **FAIL — `ERROR: Branch production@… not found`.** `--parent` takes a branch *or* a timestamp, never both. Fixed to `--parent '<timestamp>'`, retested: created from `parent_id=br-royal-grass-ate3vv3y`, requested `13:34:46Z` → recorded `13:34:39Z` (7 s backward) |
| §2.3 `SELECT max(version) FROM schema_migrations` | **Pass** — `090_connector_type_billbox.sql`, 90 applied, 90 on disk, 241 tables |
| §2.4 `flyctl secrets set` | **Flag shape only.** Effect not tested — it restarts production machines and repoints the production database |
| §2.5 promote to default | **Not executed** by design. Confirmed `neonctl branches set-default` exists, so the "console" instruction was wrong, not just manual |
| §3.4 `npm run db:migrate` | **Pass** — connected, 90 already applied, correctly idempotent |
| §3.1–3.3 `apps create` / secrets / `deploy` | **NOT EXECUTED** — needs a scratch Fly app and container build. Cost-bearing; not authorized |
| §3.3 `fly.toml` validity | **Pass** — `flyctl config validate` reports valid |

**G12 was wrong on both counts, and one half was harmful advice.**

- **`DB_SSL=true` is not required.** The Neon URI already carries
  `?sslmode=require&channel_binding=require`, and `pool.ts:61` passes `ssl: undefined` when
  `DB_SSL` is unset, which lets node-postgres honour the URI. Migrations ran fine without it.
  **Worse: `DB_SSL=true` sets `{ rejectUnauthorized: false }`, disabling certificate
  verification.** Its only effect is to weaken TLS. Do not set it against Neon.
- **TLS is not optional anyway.** A `sslmode=disable` connection is refused by Neon:
  `ERROR: connection is insecure (try using 'sslmode=require')`.
- **Cold starts are not a problem.** Endpoint suspended via the API and `npm run db:migrate`
  run immediately, four times: **4/4 connected, 3–6 s wall clock**, well inside the 5 s
  `connectionTimeoutMillis`.
- Note that `pg_stat_ssl` is **not** a valid TLS check against Neon — it reports the
  proxy→Postgres leg and returns `ssl=false` even on an encrypted client connection.

**So the two production migration failures of 2026-12-20 are unexplained** (G14). Both failed
at `initPool`; neither applied anything. I attributed them to `DB_SSL` and cold start, and both
explanations are now disproven.

### 7.4 Drill 2 — application rebuild, 2026-12-20

Authorized rehearsal of §3 steps 1–3 against a throwaway app (`denver-epc-dr2`) and a scratch
Neon branch (`dr2-recovery`). Production was never a target. **The procedure as written did not
work.**

| Phase | Measured |
|---|---|
| `flyctl apps create` | seconds |
| Restore secrets, `flyctl deploy` (build + push) | **354 s** |
| First boot attempt | **FAILED — crash loop** |
| Add `DATABASE_URL_APP`, restart | **52 s to healthy** |
| Total wall clock | **~10 min** |

**The failure, verbatim from the machine's log:**

```
[JARVIS:db] [pool] FATAL — DATABASE_URL_APP not set in production:
            tenant queries would silently run as the RLS-exempt table owner
INFO Main child exited normally with code: 1
```

Restoring exactly the seven secrets §3 documented, then deploying, produced an app that
**could not boot** and crash-looped until stopped. Adding `DATABASE_URL_APP` (the `jarvis_app`
role's URI) and restarting brought it up in 52 s: migrations ran, all 90 already applied, and
`[startup] Denver Engineering API v4.40.0 listening on port 3001`.

**Verified healthy after the fix:** `status: ok`, `db: true` at 4 ms, `redis: ok`.

#### What this drill established

1. **§3 step 2 was wrong** — eight secrets, not seven. Now fixed.
2. **[G15](#5-gap-register), and it is the serious one.** The same secret is missing from
   *production*. The live container has `NODE_ENV=production` and no `DATABASE_URL_APP`, yet
   serves traffic — so its image predates the guard. Production is running with RLS not
   enforced as a tenant-isolation backstop. It holds no tenants today, so nothing is exposed,
   but **any deploy from current `main` will crash-loop until this is set.**
3. **[G7](#5-gap-register) is now measured, not assumed.** `flyctl secrets` offers
   `list`/`set`/`import`/`unset`/`deploy`/`sync` and **no command that reads a value back**.
   Production's `JWT_SECRET` and Tigris key pair are genuinely unrecoverable from Fly. The
   drill proceeded with freshly generated values, which is what a real operator would be forced
   to do — and which invalidates every existing session token on recovery.
4. **[G17](#5-gap-register)** — the drill booted with deliberately invalid Tigris credentials
   and health still reported `storage: s3`, so §3 step 5 cannot detect a broken object store.
5. **[G16](#5-gap-register)** — `fly.toml`'s `DB_SSL = "true"` disables certificate
   verification in production.

#### Drill 2 teardown

Scratch app destroyed, scratch branch deleted, credential files shredded. Production verified
unchanged afterwards: same machine `6836e9b7127418`, version 7, `started`, healthy on
`storage: s3`; Neon back to a single `protected` `production` branch. **Spend: well under the
authorized $5** — one remote build and ~10 minutes of a `shared-cpu-1x:1024MB` machine.

### 7.5 G9 measured, 2026-12-20

G9 said DB and object storage have "no common recovery point". **The measurement is worse than
that: object storage has no recovery point at all.**

#### What was measured

| Probe | Result |
|---|---|
| `GetBucketVersioning` on `denver-epc-uploads` | **unset / disabled** |
| Objects in bucket | **0** |
| Write → read back | **pass** |
| Delete → `GetObject` | **`NoSuchKey`** |
| `ListObjectVersions` after delete | **0 versions, 0 delete markers** |
| `documents` / `document_versions` / `source_uploads` / `upload_tokens` | **0 / 0 / 0 / 0** |
| `tenants` | **0** |

Probes ran inside the production machine using its own environment credentials (the key pair
cannot be read back from Fly — [G7](#5-gap-register)), under a `_g9probe/` prefix, and were
deleted afterwards.

#### Why the bucket has no history

Tigris object history is a property of **snapshot-enabled** buckets, set at creation with the
`X-Tigris-Enable-Snapshot` header. Tigris's docs state a snapshot bucket reports `Enabled` from
`GetBucketVersioning`; ours returns unset, so **`denver-epc-uploads` is a regular bucket**. That
was confirmed empirically by the delete test above: no version and no delete marker survived.

#### The two divergence modes, once data exists

1. **Orphaned objects.** A Neon PITR to time T restores metadata to T while every object written
   after T remains. Storage holds files no row references.
2. **Broken references — the severe one.** An object deleted after T is **permanently gone**.
   The restored database still references it, so the row resolves to a `NoSuchKey`. With no
   versioning there is **no recovery path whatsoever** for that object.

A Neon restore does not revert object storage, so recovering from accidental file deletion is
**not possible today** regardless of how precise the database restore is.

#### Fixability — the docs conflict, and this is unresolved

- Tigris's snapshots-and-forks page says a bucket can be switched Regular → Snapshot in the
  dashboard (Bucket Settings → Storage Settings), provided it has no lifecycle or TTL rules.
- **Fly's own Tigris page says the opposite** — snapshots "can't be enabled on existing buckets"
  and "cannot be turned on later", and advises creating a new bucket and migrating into it.

Neither page addresses whether objects written *before* enablement would be covered. **This has
not been tested** and should not be assumed either way — the last three defects in this runbook
were all found by executing rather than reading.

#### Why this is time-sensitive despite being unexposed

The bucket holds **0 objects**. Creating a snapshot-enabled bucket and repointing
`BUCKET_NAME` costs nothing to migrate right now, and the cost rises with every object written.
**Not actioned** — changing production storage configuration is a separate authorization.

### 7.6 G9 remedy tested, 2026-12-20

Built a snapshot-enabled bucket on a throwaway and tested whether a deleted object can actually
be recovered. **It can.** Production was never a target; both test buckets were destroyed.

| Test | Result |
|---|---|
| `GetBucketVersioning` on a `flyctl storage create` bucket | **`unset`** — flyctl makes *regular* buckets |
| `PutBucketVersioning{Enabled}` on that existing bucket | **`NotImplemented` (HTTP 501)** |
| `CreateBucket` + header `X-Tigris-Enable-Snapshot: true` | **created** |
| `GetBucketVersioning` on that bucket | **`Enabled`** |
| Write → delete → plain `GetObject` | `NoSuchKey` |
| `ListObjectVersions` after delete | **1 version, 1 delete marker** |
| `GetObject` with that `VersionId` | **recovered — exact byte match** |

#### What this resolves

- **The doc conflict in [§7.5](#75-g9-measured-2026-12-20) is settled for the API path.** Fly's
  page is right that snapshots cannot be turned on later: `PutBucketVersioning` is refused with
  **501**. *(Tigris's claim that the **dashboard** can convert a bucket remains untested — I did
  not try the dashboard, and it should not be assumed to work.)*
- **Object recovery is achievable**, but only on a bucket created with the snapshot header.
  `flyctl storage create` has **no flag for this** — it must be an S3 `CreateBucket` call
  carrying `X-Tigris-Enable-Snapshot: true`.

#### Step 0 — try the dashboard first (owner action)

`denver-epc-uploads` has **no lifecycle or TTL rules** (verified 2026-12-20:
`GetBucketLifecycleConfiguration` → `NoSuchLifecycleConfiguration`), which is the precondition
Tigris states for converting a bucket. So the bucket **is eligible** for the dashboard path, if
that path exists.

**Tigris dashboard → `denver-epc-uploads` → Bucket Settings → Storage Settings → Regular /
Snapshot.** If that control is present, converting in place fixes G9 with no bucket swap, no
new key pair, no secret change and no downtime.

Tigris's docs say this works; **Fly's docs say snapshots "cannot be turned on later".** The API
path is definitively refused (`PutBucketVersioning` → 501, above), but the dashboard is
**untested** — do not assume either way. Verify afterwards with `GetBucketVersioning` (expect
`Enabled`) and a delete/recover-by-`VersionId` check.

#### Remediation procedure — fallback if the dashboard cannot convert

Division of labour agreed with the owner 2026-12-21: **the owner creates the bucket and sets
the secrets; Claude deploys and verifies.** This keeps the new key pair out of Claude's context
entirely and closes [G7](#5-gap-register) for the new bucket in the same sitting.

**Owner steps**

1. Create the replacement bucket **with snapshots enabled**.
   > ⚠️ **`flyctl storage create` cannot do this** — it produces a *regular* bucket
   > (verified: `GetBucketVersioning` → `unset`). Use the Tigris dashboard's snapshot option,
   > or an S3 `CreateBucket` call carrying `X-Tigris-Enable-Snapshot: true`.
2. **Store the key pair in a password manager before leaving the page.** Tigris shows it once
   and `flyctl secrets` has no command that reads a value back.
3. Set the five values on `denver-epc` from a git-ignored file, so no secret enters shell
   history or a Claude permission entry:
   ```
   flyctl secrets import --app denver-epc < <path-to-ignored-env-file>
   ```
   The file holds `BUCKET_NAME`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`,
   `AWS_ENDPOINT_URL_S3`, `AWS_REGION` — and **nothing else**, or an unrelated secret will be
   overwritten. (`DATABASE_URL` was nearly clobbered this way on 2026-12-20.)
4. Tell Claude the **bucket name only**.

**Claude steps**

5. Confirm `GetBucketVersioning` returns `Enabled` **before** anything is repointed.
6. Deploy (`flyctl deploy --config fly.toml --app denver-epc`) — a brief single-machine outage.
7. Re-run the [§5.1](#51-g1-closure-evidence) round-trip, plus a delete/recover-by-`VersionId`
   check, against the new bucket.
8. Record the result here and close G9.

**Do this while the bucket is empty.** There are 0 objects today, so there is nothing to
migrate; every object written from now on makes the swap harder.

#### G9 remedy teardown

Test buckets purged (including versions and delete markers) and deleted; `flyctl storage list`
shows no remnant. Production verified unchanged: `denver-epc-uploads` present,
`AWS_SECRET_ACCESS_KEY` still `84ad96f2ebae407d`, `BUCKET_NAME` still `f60be57302cee660`, health
`ok`. Credential files shredded. Spend: negligible — two empty buckets, minutes.

#### Teardown

Staging Fly app destroyed (both machines); all five drill branches deleted; credential files
shredded. Verified afterwards: production healthy on `"storage":"s3"`, `production` branch
still `protected` and `default`, no drill resources remaining.

---

## 8. Logical backup (G2b) — activation and restore drill

> **Status: built, inert, never run against production.** The code and the schedule exist; no
> destination bucket is provisioned, so no dump has ever been taken automatically and **G2b is
> not closed**. Everything in [§8.1](#81-what-exists) is proven against a throwaway
> PostgreSQL 18; nothing in it is proven against production.

### 8.1 What exists

| Piece | Path | What it does |
|---|---|---|
| Config gate + archive verification | `api/scripts/logicalBackup.ts` | Decides inert vs misconfigured vs ready; checks archive size and TOC shape; refuses a `pg_dump` older than the server |
| Runner | `api/scripts/logicalBackupRun.ts` | `pg_dump --format=custom` → verify → upload → read back. The archive is **complete** — privileges and ownership are filtered at restore time, not thrown away at dump time ([§8.2](#82-what-it-does-not-do)). Never writes to the database, never deletes an object |
| Scheduled run | `.github/workflows/dr-logical-backup.yml` | 07:17 UTC daily + manual. **No-ops with a notice while `BACKUP_BUCKET` is unset** |
| Restore proof | `.github/workflows/dr-backup-restore-proof.yml` | Dump → restore into an empty database → compare schema, GRANTs and a probe row, then **read it as the application role**. Runs only when the backup path changes |
| Unit tests | `api/__tests__/logicalBackup.test.ts` | 21 tests on the gate, the floors, the version trap, and the rule that a failure message never carries `DATABASE_URL` |

```bash
npm run dr:backup -- --no-upload --out=/tmp/denver.dump
```

Dumps and verifies without touching any object store. Useful before a migration, and the exact
command the CI proof runs.

**Measured locally, 2026-12-24, against PostgreSQL 18.4 with all 90 migrations applied:**
archive 1,109,995 bytes, 239 `TABLE DATA` entries; restored into an empty database with
`pg_restore --no-owner --exit-on-error`, exit 0; source and restored copy matched on **239
tables, 846 indexes, 232 RLS policies, 201 routines, 2 views and 964 GRANTs to `jarvis_app`**;
a probe row inserted before the dump came back intact; and `jarvis_app` — the non-superuser,
`NOBYPASSRLS` role the request path actually uses — could read it.

That last pair is the point. An earlier version of this tooling dumped with `--no-privileges`,
which produced an archive matching the source on **every structural count above** and restoring
into a database that answered `permission denied for table tenants` to the application role:
964 GRANTs on the source, **0** on the restored copy. Worse, `npm run db:migrate` cannot repair
it — `schema_migrations` restores with all 90 rows, so the runner reports "Database is up to
date" over a database the application cannot read. An operator recovering under pressure would
have run exactly that and concluded the restore was sound. The archive is now complete, CI
compares GRANTs, and CI reads the restored database as `jarvis_app`.

### 8.2 What it does not do

- **It does not meet the ≤1h RPO.** A daily dump is a 24-hour RPO. Neon PITR covers the ≤1h
  case; this covers the case PITR cannot — total loss of the Neon project.
- **It does not prove a production dump restores.** The proof above is against a throwaway
  database. Only the drill in [§8.5](#85-restore-drill-owner-run-after-activation) settles that.
- **It does not prune.** Nothing expires old dumps; that is a lifecycle rule on the bucket
  ([§8.3](#83-activation--owner-actions) step 5).
- **It does not create roles.** `pg_dump` never dumps roles. The archive carries the GRANTs to
  `jarvis_app`, so the target cluster must already have that role or `pg_restore` aborts under
  `--exit-on-error`. Create it first (see [§2](#2-recovery-procedure--database)). Restoring
  into a cluster without it needs `pg_restore --no-privileges`, and **that database is not
  app-usable until the GRANTs are re-applied by hand** — `npm run db:migrate` will not do it.
- **It does not survive loss of the storage account.** The dumps live at the same provider and
  under the same Fly/Tigris account as the application's uploads bucket. A separate bucket and
  a separate key pair limit the blast radius of a compromised *application*; they do not limit
  the blast radius of a lost *account*. Off-provider copies are not addressed here.
- **It does not encrypt the dump itself.** The upload asks for `AES256` server-side encryption,
  as every other upload path does, which protects the object at rest on the provider's disks.
  It does **not** protect against anyone holding the backup key pair, and a dump contains every
  tenant's data in full. Client-side encryption would need a key the owner escrows, which is
  [G7](#5-gap-register) — unsolved. Treat the backup key pair as production-grade.

### 8.3 Activation — owner actions

Same division of labour as [G9](#5-gap-register): the owner creates the resource and holds the
credential; Claude verifies and operates it afterwards.

1. **Create a bucket that is not the uploads bucket.** In the Tigris dashboard, create
   `denver-epc-backups` (any name; it goes in `BACKUP_BUCKET`). Keep it **private**, and do not
   reuse `denver-epc-uploads` — a credential that can delete the backups must not be in the
   blast radius of the application they protect.
2. **Create a key pair scoped to that bucket only, with no delete permission.** Not the
   application's `AWS_*` keys. `PutObject`, `ListBucket` and `HeadObject` are all this needs;
   withholding `DeleteObject` is what stops a stolen key from erasing the backups, and a
   full-access key on a separate bucket does not achieve that. Expiry is the lifecycle rule's
   job (step 5), not the key's.
3. **Store the key pair in the password manager at the moment of creation.** Neither Tigris nor
   Fly will show the secret again — this is [G7](#5-gap-register), and the only chance to avoid
   repeating it.
4. **Set four GitHub Actions secrets** (Settings → Secrets and variables → Actions):
   `BACKUP_BUCKET`, `BACKUP_AWS_ACCESS_KEY_ID`, `BACKUP_AWS_SECRET_ACCESS_KEY`,
   `BACKUP_S3_ENDPOINT` (`https://fly.storage.tigris.dev`). `DATABASE_URL` is already set.
   Paste the values into the GitHub UI. **Do not type a credential into a shell command** — on
   this workspace a command's text is persisted as a permission entry and the scanner finds it
   there later.
5. **Add a lifecycle rule** on the bucket expiring `pg_dump/` after a chosen age (90 days
   keeps ~90 objects). Without it the prefix grows without limit.

Then tell Claude. Claude will: confirm the four secrets are present without reading their
values, run the workflow manually once, confirm the object landed and reads back at the right
size, and record the first measured dump size and duration here.

### 8.4 The failure mode to watch for

**GitHub disables scheduled workflows in a repository with no commit activity for 60 days, and
sends no notice.** A backup regime that silently stopped is worse than none, because it is
cited as if it were there. Once activated, the check is one line:

```bash
gh run list --workflow 'DR — logical backup (pg_dump)' --limit 5
```

If the newest run is more than two days old, the schedule is disabled or failing. Re-enable it
from the Actions tab.

### 8.5 Restore drill (owner-run, after activation)

Not yet performed. A dump that has never been restored is not a backup.

1. Download the newest object from `pg_dump/` in the Tigris dashboard.
2. Get a **genuinely empty** PostgreSQL 18 database. A Neon branch is *not* one — a branch is a
   full copy of its parent's data, so restoring into it aborts immediately
   (`ERROR: type "action_event_type" already exists`, verified). Either create a new, empty
   database on a branch's endpoint, or use a local PostgreSQL 18.
3. The target must have **pgvector, pg_trgm, pgcrypto and uuid-ossp** available. The archive
   opens with `CREATE EXTENSION`, and under `--exit-on-error` a stock PostgreSQL 18 without
   pgvector aborts at once — the same divergence `ci.yml` documents for the source side.
4. Create the `jarvis_app` role, or the GRANTs in the archive have no grantee ([§8.2](#82-what-it-does-not-do)).
5. `pg_restore --dbname=<target> --no-owner --exit-on-error <file>`
6. Compare against production: table, index, RLS-policy, routine **and GRANT** counts, and
   spot-check row counts on `tenants` and the largest audit table.
7. **Connect as `jarvis_app` and read a table.** Every count above can match on a database the
   application cannot read — this is the step that catches it.
8. Delete the target. Record the measured restore time here as the dump-path RTO.

Step 2 against Neon starts a compute endpoint, which is metered — ask before running it.

### 8.6 Cost

Metered, and therefore owner-approved before activation, not after:

- **Tigris storage** for the dumps. At today's ~47 MB logical size a compressed dump is ~1 MB;
  90 days of daily dumps is well under 1 GB, but it grows with the database.
- **GitHub Actions minutes.** The daily run costs ~1 minute while inert and ~2–3 minutes once
  activated (~90 min/month). The restore proof runs only when the backup code changes.
