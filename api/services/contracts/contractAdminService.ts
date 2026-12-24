/**
 * Denver Engineering — bonds and insurance, claims, delay damages.
 *
 * Money decided here (a settled claim) is a record for the project team. Denver
 * keeps no ledger, so nothing in this file posts to accounting.
 */
import { tenantQuery, tenantTransaction } from '../../db/pool'
import { type Body, RuleError, notFound, num, today, isFuture } from '../epc/common'
import { delayDamages, validity } from '../epc/rules'

type Row = Record<string, unknown>

const SECURITY_KINDS = ['performance_bond', 'payment_bond', 'advance_payment_bond', 'warranty_bond',
  'insurance_liability', 'insurance_builders_risk', 'insurance_workers_comp', 'insurance_professional'] as const

// ─── Bonds and insurance ──────────────────────────────────────────────────────

export async function listSecurities(tenantId: string, projectId: string): Promise<Row[]> {
  const rows = (await tenantQuery(tenantId,
    `SELECT id, kind, provider, reference, amount, effective_date::text AS effective_date, expiry_date::text AS expiry_date, released_at, notes
       FROM project_securities WHERE tenant_id=$1 AND project_id=$2 ORDER BY kind, effective_date`, [tenantId, projectId])).rows
  return rows.map(r => ({ ...r, status: r['released_at'] ? 'released' : validity(String(r['effective_date']), r['expiry_date'] as string | null, today()) }))
}

export async function createSecurity(tenantId: string, projectId: string, userId: string, b: Body): Promise<Row> {
  const from = b.requiredDate('effective_date'), to = b.date('expiry_date')
  if (to && to < from) throw new RuleError('The expiry date is before the effective date.', 422)
  return (await tenantQuery(tenantId,
    `INSERT INTO project_securities (tenant_id, project_id, kind, provider, reference, amount, effective_date, expiry_date, notes, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
    [tenantId, projectId, b.requiredOneOf('kind', SECURITY_KINDS), b.requiredText('provider', 255), b.requiredText('reference', 255), b.requiredNumber('amount', 0), from, to, b.text('notes'), userId])).rows[0]!
}

export async function releaseSecurity(tenantId: string, id: string, userId: string): Promise<Row> {
  const row = (await tenantQuery(tenantId,
    `UPDATE project_securities SET released_at=now(), released_by=$3, updated_at=now() WHERE id=$1 AND tenant_id=$2 AND released_at IS NULL RETURNING id, released_at`, [id, tenantId, userId])).rows[0]
  if (!row) throw new RuleError('This has already been released.')
  return row
}

// ─── Claims ───────────────────────────────────────────────────────────────────

export async function listClaims(tenantId: string, projectId: string): Promise<Row[]> {
  return (await tenantQuery(tenantId,
    `SELECT c.id, c.claim_no, c.direction, c.category, c.title, c.description, c.event_date::text AS event_date, c.notice_due::text AS notice_due,
            c.notice_date::text AS notice_date, (COALESCE(c.notice_date, CURRENT_DATE) > c.notice_due) IS TRUE AS notice_late,
            c.amount_claimed, c.days_claimed, c.status, c.settled_amount, c.settled_days, c.decision_notes, co.co_number AS change_order_number
       FROM claims c LEFT JOIN change_orders co ON co.id = c.change_order_id
      WHERE c.tenant_id=$1 AND c.project_id=$2 ORDER BY c.claim_no DESC`, [tenantId, projectId])).rows
}

export function createClaim(tenantId: string, projectId: string, userId: string, b: Body): Promise<Row> {
  const event = b.requiredDate('event_date')
  if (isFuture(event)) throw new RuleError('The event date cannot be in the future.', 422)
  const values = [b.requiredOneOf('direction', ['to_owner', 'from_subcontractor'] as const), b.requiredOneOf('category', ['delay', 'disruption', 'scope', 'payment', 'other'] as const),
    b.requiredText('title', 255), b.text('description'), event, b.date('notice_due'), b.number('amount_claimed', 0) ?? 0, b.integer('days_claimed', 0, 36_500) ?? 0]
  return tenantTransaction(tenantId, async client => {
    // Locking the project serializes claim numbering.
    if (!(await client.query('SELECT 1 FROM projects WHERE id=$1 FOR NO KEY UPDATE', [projectId])).rows[0]) throw notFound('Project')
    return (await client.query(
      `INSERT INTO claims (tenant_id, project_id, claim_no, direction, category, title, description, event_date, notice_due, amount_claimed, days_claimed, created_by)
       VALUES ($1,$2,(SELECT COALESCE(MAX(claim_no),0)+1 FROM claims WHERE project_id=$2),$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [tenantId, projectId, ...values, userId])).rows[0]
  })
}

export async function submitClaim(tenantId: string, id: string, b: Body): Promise<Row> {
  const notice = b.requiredDate('notice_date')
  if (isFuture(notice)) throw new RuleError('The notice date cannot be in the future.', 422)
  const row = (await tenantQuery(tenantId,
    `UPDATE claims SET status='submitted', notice_date=$3, updated_at=now() WHERE id=$1 AND tenant_id=$2 AND status='draft' AND event_date <= $3 RETURNING id, status`, [id, tenantId, notice])).rows[0]
  if (!row) throw new RuleError('Only a draft claim can be submitted, with a notice date on or after the event.')
  return row
}

export function settleClaim(tenantId: string, id: string, userId: string, b: Body): Promise<Row> {
  const amount = b.requiredNumber('settled_amount', 0), days = b.integer('settled_days', 0, 36_500), notes = b.requiredText('decision_notes')
  if (days == null) throw new RuleError('settled days is required.', 422)
  const changeOrder = b.uuid('change_order_id')
  return tenantTransaction(tenantId, async client => {
    const c = (await client.query('SELECT project_id, status FROM claims WHERE id=$1 FOR UPDATE', [id])).rows[0]
    if (!c) throw notFound('Claim')
    if (c.status !== 'submitted') throw new RuleError('Only a submitted claim can be settled.')
    if (changeOrder && !(await client.query('SELECT 1 FROM change_orders WHERE id=$1 AND project_id=$2', [changeOrder, c.project_id])).rows[0]) throw notFound('Change order')
    return (await client.query(
      `UPDATE claims SET status='settled', settled_amount=$2, settled_days=$3, decision_notes=$4, change_order_id=$5, decided_by=$6, decided_at=now(), updated_at=now()
        WHERE id=$1 RETURNING id, status, settled_amount, settled_days`, [id, amount, days, notes, changeOrder, userId])).rows[0]
  })
}

async function endClaim(tenantId: string, id: string, userId: string, b: Body, to: 'rejected' | 'withdrawn', from: string[]): Promise<Row> {
  const row = (await tenantQuery(tenantId,
    `UPDATE claims SET status=$3, decision_notes=$4, decided_by=$5, decided_at=now(), updated_at=now()
      WHERE id=$1 AND tenant_id=$2 AND status = ANY($6) RETURNING id, status`, [id, tenantId, to, b.requiredText('decision_notes'), userId, from])).rows[0]
  if (!row) throw new RuleError(`This claim can no longer be ${to}.`)
  return row
}
export const rejectClaim   = (t: string, id: string, u: string, b: Body) => endClaim(t, id, u, b, 'rejected', ['submitted'])
export const withdrawClaim = (t: string, id: string, u: string, b: Body) => endClaim(t, id, u, b, 'withdrawn', ['draft', 'submitted'])

// ─── Delay damages ────────────────────────────────────────────────────────────

/**
 * With no contract terms there is no result: an exposure of $0 would read as
 * "nothing at risk" when the truth is that nobody entered the terms.
 */
export async function getDelayDamages(tenantId: string, projectId: string): Promise<Row> {
  const [terms, project, extension] = await Promise.all([
    tenantQuery(tenantId, `SELECT completion_date::text AS completion_date, grace_days, rate_per_day, cap_amount FROM delay_damage_terms WHERE tenant_id=$1 AND project_id=$2`, [tenantId, projectId]),
    tenantQuery(tenantId, `SELECT actual_finish::text AS actual_finish, planned_finish::text AS planned_finish FROM projects WHERE tenant_id=$1 AND id=$2`, [tenantId, projectId]),
    // Only days the owner granted count. A claim written up as an approved change order is counted through the change order.
    tenantQuery(tenantId,
      `SELECT (SELECT COALESCE(SUM(schedule_impact_days),0) FROM change_orders WHERE tenant_id=$1 AND project_id=$2 AND status='approved')::int AS change_order_days,
              (SELECT COALESCE(SUM(c.settled_days),0) FROM claims c LEFT JOIN change_orders co ON co.id = c.change_order_id
                WHERE c.tenant_id=$1 AND c.project_id=$2 AND c.status='settled' AND c.direction='to_owner' AND co.status IS DISTINCT FROM 'approved')::int AS claim_days`, [tenantId, projectId]),
  ])
  const t = terms.rows[0], p = project.rows[0], e = extension.rows[0]
  if (!p) throw notFound('Project')
  const changeOrderDays = num(e?.['change_order_days']), claimDays = num(e?.['claim_days'])
  return {
    terms: t ?? null,
    extension: { changeOrderDays, claimDays },
    result: t ? delayDamages({
      completionDate: String(t['completion_date']), graceDays: num(t['grace_days']), ratePerDay: num(t['rate_per_day']),
      capAmount: t['cap_amount'] == null ? null : num(t['cap_amount']), extensionDays: changeOrderDays + claimDays,
      actualFinish: p['actual_finish'] as string | null, plannedFinish: p['planned_finish'] as string | null, today: today(),
    }) : null,
  }
}

export async function saveDelayTerms(tenantId: string, projectId: string, userId: string, b: Body): Promise<Row> {
  await tenantQuery(tenantId,
    `INSERT INTO delay_damage_terms (tenant_id, project_id, completion_date, grace_days, rate_per_day, cap_amount, updated_by) VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (tenant_id, project_id) DO UPDATE SET completion_date=$3, grace_days=$4, rate_per_day=$5, cap_amount=$6, updated_by=$7, updated_at=now()`,
    [tenantId, projectId, b.requiredDate('completion_date'), b.integer('grace_days', 0, 3650) ?? 0, b.requiredNumber('rate_per_day', 0.01), b.number('cap_amount', 0.01), userId])
  return getDelayDamages(tenantId, projectId)
}
