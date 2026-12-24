/**
 * Denver Engineering — closeout: performance guarantees, spares/training/manuals,
 * warranties. Results, completion and end dates are derived on read and never
 * stored, so they cannot disagree with the figures beside them.
 */
import { tenantQuery } from '../../db/pool'
import { type Body, RuleError, num, today, isFuture, logRemoval } from '../epc/common'
import { addMonths, evaluateGuarantee, validity } from '../epc/rules'

type Row = Record<string, unknown>

// ─── Performance guarantees ───────────────────────────────────────────────────

export async function listGuarantees(tenantId: string, projectId: string): Promise<Row[]> {
  const rows = (await tenantQuery(tenantId,
    `SELECT id, parameter, unit, guaranteed_value, direction, tolerance_pct, measured_value, test_date::text AS test_date, test_conditions
       FROM performance_guarantees WHERE tenant_id=$1 AND project_id=$2 ORDER BY created_at`, [tenantId, projectId])).rows
  return rows.map(r => ({ ...r, ...evaluateGuarantee({
    guaranteed: num(r['guaranteed_value']), direction: r['direction'] as 'min' | 'max', tolerancePct: num(r['tolerance_pct']),
    measured: r['measured_value'] == null ? null : num(r['measured_value']),
  }) }))
}

export async function createGuarantee(tenantId: string, projectId: string, userId: string, b: Body): Promise<Row> {
  return (await tenantQuery(tenantId,
    `INSERT INTO performance_guarantees (tenant_id, project_id, parameter, unit, guaranteed_value, direction, tolerance_pct, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
    [tenantId, projectId, b.requiredText('parameter', 255), b.requiredText('unit', 50), b.requiredNumber('guaranteed_value', -1e13, 1e13),
     b.requiredOneOf('direction', ['min', 'max'] as const), b.number('tolerance_pct', 0, 100) ?? 0, userId])).rows[0]!
}

/** Records the measurement only. The guaranteed figure is contractual: a wrong one is removed before the test and entered again. */
export async function recordTest(tenantId: string, id: string, b: Body): Promise<Row> {
  const date = b.requiredDate('test_date')
  if (isFuture(date)) throw new RuleError('The test date cannot be in the future.', 422)
  return (await tenantQuery(tenantId,
    `UPDATE performance_guarantees SET measured_value=$3, test_date=$4, test_conditions=$5, updated_at=now() WHERE id=$1 AND tenant_id=$2 RETURNING id`,
    [id, tenantId, b.requiredNumber('measured_value', -1e13, 1e13), date, b.text('test_conditions')])).rows[0]!
}

export async function removeGuarantee(tenantId: string, id: string, userId: string): Promise<Row> {
  const row = (await tenantQuery(tenantId,
    `WITH gone AS (DELETE FROM performance_guarantees WHERE id=$1 AND tenant_id=$2 AND test_date IS NULL RETURNING *), ${logRemoval('performance_guarantees', '$3')} SELECT id FROM gone`,
    [id, tenantId, userId])).rows[0]
  if (!row) throw new RuleError('A guarantee that has been tested cannot be removed.')
  return row
}

// ─── Spare parts, training, manuals ───────────────────────────────────────────

export async function listCloseoutItems(tenantId: string, projectId: string): Promise<Row[]> {
  return (await tenantQuery(tenantId,
    `SELECT id, kind, description, reference, qty_required, qty_delivered, due_date::text AS due_date, delivered_on::text AS delivered_on, received_by,
            CASE WHEN qty_delivered >= qty_required THEN 'complete' WHEN due_date < CURRENT_DATE THEN 'overdue' WHEN qty_delivered > 0 THEN 'partial' ELSE 'open' END AS status
       FROM closeout_items WHERE tenant_id=$1 AND project_id=$2 ORDER BY kind, created_at`, [tenantId, projectId])).rows
}

export async function createCloseoutItem(tenantId: string, projectId: string, userId: string, b: Body): Promise<Row> {
  return (await tenantQuery(tenantId,
    `INSERT INTO closeout_items (tenant_id, project_id, kind, description, reference, qty_required, due_date, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
    [tenantId, projectId, b.requiredOneOf('kind', ['spare_part', 'training', 'manual'] as const), b.requiredText('description'),
     b.text('reference', 255), b.number('qty_required', 0.01, 1e9) ?? 1, b.date('due_date'), userId])).rows[0]!
}

/** The running total, with the date and receiver of the latest delivery. Setting it back to 0 takes both back too. */
export async function recordDelivery(tenantId: string, id: string, b: Body): Promise<Row> {
  return (await tenantQuery(tenantId,
    `UPDATE closeout_items SET qty_delivered=$3::numeric, delivered_on=CASE WHEN $3::numeric > 0 THEN $4::date END, received_by=CASE WHEN $3::numeric > 0 THEN $5::text END, updated_at=now()
      WHERE id=$1 AND tenant_id=$2 RETURNING id`,
    [id, tenantId, b.requiredNumber('qty_delivered', 0, 1e9), b.requiredDate('delivered_on'), b.requiredText('received_by', 255)])).rows[0]!
}

export async function removeCloseoutItem(tenantId: string, id: string, userId: string): Promise<Row> {
  const row = (await tenantQuery(tenantId,
    `WITH gone AS (DELETE FROM closeout_items WHERE id=$1 AND tenant_id=$2 AND qty_delivered = 0 RETURNING *), ${logRemoval('closeout_items', '$3')} SELECT id FROM gone`,
    [id, tenantId, userId])).rows[0]
  if (!row) throw new RuleError('An item with a recorded delivery cannot be removed.')
  return row
}

// ─── Warranties ───────────────────────────────────────────────────────────────

export async function listWarranties(tenantId: string, projectId: string): Promise<Row[]> {
  const rows = (await tenantQuery(tenantId,
    `SELECT id, item, equipment_tag, provider, start_date::text AS start_date, duration_months, terms
       FROM warranties WHERE tenant_id=$1 AND project_id=$2 ORDER BY start_date, created_at`, [tenantId, projectId])).rows
  return rows.map(r => {
    const start = String(r['start_date']), end = addMonths(start, num(r['duration_months']))
    return { ...r, end_date: end, status: validity(start, end, today(), 60) }
  })
}

export async function createWarranty(tenantId: string, projectId: string, userId: string, b: Body): Promise<Row> {
  const months = b.integer('duration_months', 1, 600)
  if (months == null) throw new RuleError('duration months is required.', 422)
  return (await tenantQuery(tenantId,
    `INSERT INTO warranties (tenant_id, project_id, item, equipment_tag, provider, start_date, duration_months, terms, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
    [tenantId, projectId, b.requiredText('item', 255), b.text('equipment_tag', 100), b.requiredText('provider', 255), b.requiredDate('start_date'), months, b.text('terms'), userId])).rows[0]!
}

export const removeWarranty = async (tenantId: string, id: string, userId: string): Promise<Row> =>
  (await tenantQuery(tenantId,
    `WITH gone AS (DELETE FROM warranties WHERE id=$1 AND tenant_id=$2 RETURNING *), ${logRemoval('warranties', '$3')} SELECT id FROM gone`,
    [id, tenantId, userId])).rows[0]!
