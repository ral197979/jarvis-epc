/**
 * Denver Engineering — purchase order rules and expediting.
 *
 *   draft → pending_approval → approved → issued → (partial_delivery) → delivered → invoiced → closed
 *
 * `approved` is written only by the approve route, `issued` only by the issue
 * route, `delivered` only by recording the delivery milestone. Once an order is
 * approved its money is frozen: the approval was of that amount. A part delivery
 * recorded by mistake goes back to `issued` through the issue route.
 */
import { tenantQuery, tenantTransaction } from '../../db/pool'
import { type Body, RuleError, notFound, num, usableVendor, isFuture } from '../epc/common'
import { milestoneBlocker, PO_MILESTONES, type MilestoneState, type PoMilestoneKind } from '../epc/rules'
import { createMilestones } from './bidEvaluationService'

type Row = Record<string, unknown>

/** Status moves an ordinary edit may make. Everything else has its own route. */
export const PO_EDIT_MOVES: Record<string, readonly string[]> = {
  draft:            ['pending_approval', 'cancelled'],
  pending_approval: ['draft', 'cancelled'],
  issued:           ['partial_delivery'],
  delivered:        ['invoiced'],
  invoiced:         ['closed'],
}
const BEFORE_APPROVAL = ['draft', 'pending_approval']
const MONEY  = ['currency', 'subtotal', 'tax_amount', 'total_amount', 'line_items'] as const
const FIELDS = ['title', 'status', ...MONEY, 'received_amount', 'required_date', 'shipping_to', 'notes', 'metadata'] as const

/** Commitments are added up per project and there are no exchange rates, so an order is held in its project's currency. */
function inProjectCurrency(currency: string | null, project: string): string {
  if (currency && currency.toUpperCase() !== project.trim().toUpperCase()) throw new RuleError(`This project is kept in ${project.trim()}. Enter the order in ${project.trim()}.`, 422)
  return project
}

export function createPurchaseOrder(tenantId: string, userId: string, b: Body, raw: Row): Promise<Row> {
  const subtotal = b.number('subtotal', 0), tax = b.number('tax_amount', 0) ?? 0
  const total = b.number('total_amount', 0) ?? (subtotal ?? 0) + tax
  const status = b.oneOf('status', ['draft', 'pending_approval'] as const) ?? 'draft'
  const projectId = b.requiredUuid('project_id'), vendorId = b.requiredUuid('vendor_id'), contractId = b.uuid('contract_id')
  const number = b.requiredText('po_number', 100), title = b.requiredText('title', 255)
  return tenantTransaction(tenantId, async client => {
    const project = (await client.query('SELECT currency FROM projects WHERE id=$1', [projectId])).rows[0]
    if (!project) throw notFound('Project')
    await usableVendor(client, vendorId)
    if (contractId && !(await client.query('SELECT 1 FROM contracts WHERE id=$1 AND project_id=$2', [contractId, projectId])).rows[0]) throw notFound('Contract')
    if ((await client.query('SELECT 1 FROM purchase_orders WHERE po_number=$1', [number])).rows[0]) throw new RuleError(`PO number ${number} is already used.`)
    const po = (await client.query(
      `INSERT INTO purchase_orders (tenant_id, project_id, vendor_id, contract_id, po_number, title, status, currency, subtotal, tax_amount, total_amount,
                                    required_date, line_items, shipping_to, notes, metadata, long_lead, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING *`,
      [tenantId, projectId, vendorId, contractId, number, title, status, inProjectCurrency(b.text('currency', 3), project.currency), subtotal ?? total - tax, tax, total,
       b.date('required_date'), JSON.stringify(raw['line_items'] ?? []), b.text('shipping_to'), b.text('notes'), JSON.stringify(raw['metadata'] ?? {}),
       b.boolean('long_lead') ?? false, userId])).rows[0]
    await createMilestones(client, tenantId, po.id, b.boolean('track_milestones') ? PO_MILESTONES : ['delivered'])
    return po
  })
}

/** An edit is held to the same limits as the original entry. */
function readField(b: Body, raw: Row, key: typeof FIELDS[number]): unknown {
  switch (key) {
    case 'title':         return b.requiredText(key, 255)
    case 'status':        return b.requiredText(key, 30)
    case 'currency':      return b.requiredText(key, 3)
    case 'subtotal': case 'tax_amount': case 'total_amount': case 'received_amount': return b.number(key, 0) ?? 0
    case 'required_date': return b.date(key)
    case 'line_items':    return JSON.stringify(raw[key] ?? [])
    case 'metadata':      return JSON.stringify(raw[key] ?? {})
    case 'shipping_to': case 'notes': return b.text(key)
  }
}

export async function updatePurchaseOrder(tenantId: string, id: string, b: Body, raw: Row): Promise<Row> {
  const keys = FIELDS.filter(f => b.has(f))
  if (!keys.length) throw new RuleError('No valid fields.', 422)
  const values = new Map<string, unknown>(keys.map(k => [k, readField(b, raw, k)]))
  return tenantTransaction(tenantId, async client => {
    const po = (await client.query(
      `SELECT po.status::text, po.bid_submission_id, po.subtotal, po.tax_amount, p.currency AS project_currency
         FROM purchase_orders po JOIN projects p ON p.id = po.project_id WHERE po.id=$1 FOR UPDATE OF po`, [id])).rows[0]
    if (!po) throw notFound('Purchase order')
    const next = values.get('status')
    if (next !== undefined && next !== po.status && !PO_EDIT_MOVES[po.status]?.includes(String(next))) {
      throw new RuleError(`An order that is ${po.status.replace(/_/g, ' ')} cannot be changed to ${String(next).replace(/_/g, ' ')} here.`)
    }
    const money = keys.some(k => (MONEY as readonly string[]).includes(k))
    if (money && !BEFORE_APPROVAL.includes(po.status)) throw new RuleError('The amount is fixed once an order has been approved.')
    if (money && po.bid_submission_id) throw new RuleError('The amount comes from the awarded bid. Rescind the award to change it.')
    if (keys.includes('title') && !BEFORE_APPROVAL.includes(po.status)) throw new RuleError('The title is fixed once an order has been approved.')
    if (values.has('currency')) values.set('currency', inProjectCurrency(values.get('currency') as string, po.project_currency))
    // A new subtotal or tax without a total would leave the three disagreeing.
    // Only a real change counts: a form sends both back when someone edits the address.
    const changed = (k: 'subtotal' | 'tax_amount') => values.has(k) && num(values.get(k)) !== num(po[k])
    if (!values.has('total_amount') && (changed('subtotal') || changed('tax_amount'))) {
      values.set('total_amount', num(values.get('subtotal') ?? po.subtotal) + num(values.get('tax_amount') ?? po.tax_amount))
    }
    if (next === 'partial_delivery' && po.status === 'issued') {
      const steps = (await client.query('SELECT kind, actual_date::text AS actual_date, result FROM po_milestones WHERE purchase_order_id=$1', [id])).rows as MilestoneState[]
      const blocked = milestoneBlocker('shipped', steps)
      if (blocked) throw new RuleError(blocked)
    }
    const cols = [...values.keys()]
    return (await client.query(`UPDATE purchase_orders SET ${cols.map((k, i) => `${k}=$${i + 2}`).join(', ')} WHERE id=$1 RETURNING *`, [id, ...values.values()])).rows[0]
  })
}

/** `undo` takes back a part delivery recorded by mistake. It has to be asked for, so a stale "Issue" click cannot do it. */
export async function issuePurchaseOrder(tenantId: string, id: string, b: Body): Promise<Row> {
  const undo = b.boolean('undo') === true
  const po = (await tenantQuery(tenantId,
    `UPDATE purchase_orders SET status='issued', issued_date=COALESCE(issued_date, CURRENT_DATE)
      WHERE id=$1 AND tenant_id=$2 AND status::text = $3 RETURNING *`, [id, tenantId, undo ? 'partial_delivery' : 'approved'])).rows[0]
  if (!po) throw new RuleError(undo ? 'There is no part delivery to undo on this order.' : 'Only an approved order can be issued.')
  return po
}

/** Cancelling a committed order. Before approval an ordinary edit does it. */
export async function cancelPurchaseOrder(tenantId: string, id: string, b: Body): Promise<Row> {
  const reason = b.requiredText('reason')
  const po = (await tenantQuery(tenantId,
    `UPDATE purchase_orders SET status='cancelled', notes=concat_ws(E'\\n', notes, 'Cancelled: ' || $3::text)
      WHERE id=$1 AND tenant_id=$2 AND status IN ('draft','pending_approval','approved','issued') RETURNING *`, [id, tenantId, reason])).rows[0]
  if (!po) throw new RuleError('An order cannot be cancelled once goods have been received.')
  return po
}

// ─── Milestones ───────────────────────────────────────────────────────────────

export async function listMilestones(tenantId: string, poId: string): Promise<Row[]> {
  const rows = (await tenantQuery(tenantId,
    `SELECT id, kind, planned_date::text AS planned_date, forecast_date::text AS forecast_date, actual_date::text AS actual_date, result, notes, history,
            (COALESCE(actual_date, forecast_date, CASE WHEN planned_date < CURRENT_DATE THEN CURRENT_DATE END) > planned_date) IS TRUE AS late
       FROM po_milestones WHERE purchase_order_id=$1 AND tenant_id=$2`, [poId, tenantId])).rows as (Row & MilestoneState)[]
  const order = PO_MILESTONES as readonly string[]
  return rows.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind))
    .map(r => ({ ...r, blocked_by: r.actual_date ? null : milestoneBlocker(r.kind, rows) }))
}

/** Start full expediting on an order that only tracks delivery. */
export function trackMilestones(tenantId: string, poId: string): Promise<{ added: true }> {
  return tenantTransaction(tenantId, async client => {
    const po = (await client.query('SELECT status::text FROM purchase_orders WHERE id=$1 FOR UPDATE', [poId])).rows[0]
    if (!po) throw notFound('Purchase order')
    if (['delivered', 'invoiced', 'closed', 'cancelled'].includes(po.status)) throw new RuleError(`This order is already ${po.status}.`)
    await createMilestones(client, tenantId, poId, PO_MILESTONES)
    return { added: true as const }
  })
}

async function writeMilestone(tenantId: string, poId: string, kind: string, userId: string,
  change: { planned?: string | null; forecast?: string | null; actual?: string; result?: string; notes?: string | null }): Promise<Row> {
  if (!(PO_MILESTONES as readonly string[]).includes(kind)) throw notFound('Milestone')
  const k = kind as PoMilestoneKind
  return tenantTransaction(tenantId, async client => {
    const po = (await client.query('SELECT status::text FROM purchase_orders WHERE id=$1 FOR UPDATE', [poId])).rows[0]
    if (!po) throw notFound('Purchase order')
    const all = (await client.query('SELECT kind, actual_date::text AS actual_date, result FROM po_milestones WHERE purchase_order_id=$1', [poId])).rows as MilestoneState[]
    if (!all.some(m => m.kind === k)) throw notFound('Milestone')
    if (['delivered', 'invoiced', 'closed', 'cancelled'].includes(po.status)) throw new RuleError(`This order is ${po.status}; its milestones are final.`)

    const now = all.find(m => m.kind === k)!
    // What was found at a failed test, or why one was waived, is evidence. A retest adds to it.
    const settled = now.result === 'fail' || now.result === 'waived'
    if (settled && change.notes !== undefined && !change.result) throw new RuleError('The findings already recorded stay as they are. Record a new test instead.')
    if (change.actual || change.result || (change.notes !== undefined && now.actual_date)) {
      if (!['issued', 'partial_delivery'].includes(po.status)) throw new RuleError('Issue the order before recording progress on it.')
      const blocked = milestoneBlocker(k, all)
      if (blocked) throw new RuleError(blocked)
      const later = all.find(m => m.actual_date && PO_MILESTONES.indexOf(m.kind) > PO_MILESTONES.indexOf(k))
      if (later) throw new RuleError(`"${later.kind.replace(/_/g, ' ')}" is already recorded, so this step can no longer change.`)
    }
    const row = (await client.query(
      `UPDATE po_milestones SET
         planned_date  = CASE WHEN $3 THEN $4::date ELSE planned_date  END,
         forecast_date = CASE WHEN $5 THEN $6::date ELSE forecast_date END,
         actual_date   = COALESCE($7::date, actual_date),
         result        = COALESCE($8::text, result),
         notes         = CASE WHEN $11 THEN $9::text ELSE notes END,
         history       = CASE WHEN $12 THEN history || jsonb_build_object('result', result, 'date', actual_date, 'notes', notes) ELSE history END,
         updated_by=$10, updated_at=now()
       WHERE purchase_order_id=$1 AND kind=$2 RETURNING *`,
      [poId, k, change.planned !== undefined, change.planned ?? null, change.forecast !== undefined, change.forecast ?? null,
       change.actual ?? null, change.result ?? null, change.notes ?? null, userId,
       change.notes !== undefined || (settled && !!change.result), settled && !!change.result])).rows[0]
    if (k === 'delivered' && change.actual) await client.query(`UPDATE purchase_orders SET status='delivered', delivery_date=$2 WHERE id=$1`, [poId, change.actual])
    return row
  })
}

export function updateMilestone(tenantId: string, poId: string, kind: string, userId: string, b: Body): Promise<Row> {
  const actual = b.date('actual_date') ?? undefined
  const result = b.oneOf('result', ['pass', 'fail'] as const) ?? undefined
  if (actual && isFuture(actual)) throw new RuleError('The actual date cannot be in the future.', 422)
  if (kind === 'fat' && !!actual !== !!result) throw new RuleError('Record the factory test date and its result together.', 422)
  if (kind !== 'fat' && result) throw new RuleError('Only the factory acceptance test has a result.', 422)
  return writeMilestone(tenantId, poId, kind, userId, {
    planned:  b.has('planned_date')  ? b.date('planned_date')  : undefined,
    forecast: b.has('forecast_date') ? b.date('forecast_date') : undefined,
    actual, result, notes: b.has('notes') ? b.text('notes') : undefined,
  })
}

/** Shipping without a passed factory test is a decision, so it has its own route and needs a reason. */
export const waiveFactoryTest = (tenantId: string, poId: string, userId: string, b: Body): Promise<Row> =>
  writeMilestone(tenantId, poId, 'fat', userId, { result: 'waived', notes: b.requiredText('reason') })
