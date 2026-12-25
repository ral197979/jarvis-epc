/**
 * Denver Engineering — bid evaluation and award.
 *
 * Bids are entered while a package is `issued`, evaluated once it is `closed`,
 * and frozen when it is `awarded`. The award writes everything it implies in one
 * transaction: the winning bid, the declined ones, the package, and either a
 * subcontract or a purchase order awaiting approval.
 */
import type { PoolClient } from 'pg'
import { tenantQuery, tenantTransaction } from '../../db/pool'
import { type Body, RuleError, logRemoval, notFound, num, today, usableVendor } from '../epc/common'
import { levelBids, PO_MILESTONES } from '../epc/rules'

const LEVELING = ['scope_gap', 'exclusion', 'freight', 'tax', 'commercial', 'other'] as const
const RANKING  = ['preferred', 'runner_up'] as const

type Row = Record<string, unknown>

/** The latest offer, or the original amount for bids entered before offers existed. */
const CURRENT_AMOUNT = `COALESCE((SELECT o.amount FROM bid_offers o WHERE o.bid_submission_id = bs.id ORDER BY o.round DESC LIMIT 1), bs.bid_amount)`

async function lockPackage(client: PoolClient, id: string): Promise<Row> {
  const pkg = (await client.query('SELECT * FROM bid_packages WHERE id=$1 FOR UPDATE', [id])).rows[0]
  if (!pkg) throw notFound('Bid package')
  return pkg
}

/** Locks the package before the bid, always in that order, so two writers cannot deadlock. */
async function lockBid(client: PoolClient, submissionId: string): Promise<{ pkg: Row; bid: Row }> {
  const ref = (await client.query('SELECT bid_package_id FROM bid_submissions WHERE id=$1', [submissionId])).rows[0]
  if (!ref) throw notFound('Bid')
  const pkg = await lockPackage(client, ref.bid_package_id)
  const bid = (await client.query('SELECT * FROM bid_submissions WHERE id=$1 FOR UPDATE', [submissionId])).rows[0]
  if (!bid) throw notFound('Bid')
  return { pkg, bid }
}

function requireOpenEvaluation(pkg: Row, bid: Row): void {
  if (pkg['status'] !== 'closed') {
    throw new RuleError(pkg['status'] === 'issued' ? 'Close bidding before evaluating bids.' : `This package is ${pkg['status']}; its evaluation can no longer change.`)
  }
  if (bid['status'] !== 'pending') throw new RuleError(`This bid is ${bid['status']} and can no longer change.`)
}

// ─── Entering a bid ───────────────────────────────────────────────────────────

/** Entering it again replaces it. `revised` says whether the vendor sent a new price, which is judged against the due date, or a typing error is being fixed. */
export function enterBid(tenantId: string, packageId: string, userId: string, b: Body): Promise<Row> {
  const vendorId = b.requiredUuid('vendorId')
  const amount = b.number('bidAmount', 0)
  return tenantTransaction(tenantId, async client => {
    const pkg = await lockPackage(client, packageId)
    if (pkg['status'] !== 'issued') throw new RuleError(pkg['status'] === 'draft' ? 'Issue the package before entering bids.' : 'Bidding has closed. A later price goes in as a best-and-final offer.')
    await usableVendor(client, vendorId)
    const bid = (await client.query(
      `INSERT INTO bid_submissions (tenant_id, bid_package_id, vendor_id, bid_amount, notes, delivery_weeks, exclusions)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (bid_package_id, vendor_id) DO UPDATE
         SET bid_amount=$4, notes=$5, delivery_weeks=$6, exclusions=$7,
             submitted_at = CASE WHEN COALESCE($8::boolean, bid_submissions.bid_amount IS DISTINCT FROM $4) THEN now() ELSE bid_submissions.submitted_at END
         WHERE bid_submissions.status='pending'
       RETURNING *`,
      [tenantId, packageId, vendorId, amount, b.text('notes'), b.integer('deliveryWeeks', 0, 1000), b.text('exclusions'), b.boolean('revised')])).rows[0]
    if (!bid) throw new RuleError('This vendor has withdrawn from the package.')
    if (amount == null) await client.query('DELETE FROM bid_offers WHERE bid_submission_id=$1', [bid.id])
    else await client.query(
      `INSERT INTO bid_offers (tenant_id, bid_submission_id, round, amount, created_by) VALUES ($1,$2,1,$3,$4)
       ON CONFLICT (bid_submission_id, round) DO UPDATE SET amount=$3, created_by=$4, created_at=now()`,
      [tenantId, bid.id, amount, userId])
    return bid
  })
}

// ─── Evaluation ───────────────────────────────────────────────────────────────

export async function getEvaluation(tenantId: string, packageId: string): Promise<Row> {
  const [pkgRes, bidsRes, offersRes, levelingRes] = await Promise.all([
    tenantQuery(tenantId,
      `SELECT id, project_id, pkg_number, title, scope, package_type, status::text, budget_amount, long_lead, rescinded_reason,
              bid_due_date::text AS bid_due_date, required_on_site::text AS required_on_site
         FROM bid_packages WHERE id=$1 AND tenant_id=$2`, [packageId, tenantId]),
    tenantQuery(tenantId,
      `SELECT bs.id, bs.vendor_id, v.name AS vendor_name, v.status::text AS vendor_status, bs.status::text, bs.bid_amount,
              ${CURRENT_AMOUNT} AS current_amount, bs.notes, bs.compliant, bs.compliance_notes, bs.technical_score,
              bs.delivery_weeks, bs.exclusions, bs.ranking, bs.submitted_at,
              (bp.bid_due_date IS NOT NULL AND bs.submitted_at::date > bp.bid_due_date) AS late,
              q.status AS prequalification, (q.expires_on < CURRENT_DATE) AS prequalification_expired
         FROM bid_submissions bs
         JOIN bid_packages bp ON bp.id = bs.bid_package_id
         JOIN vendors v ON v.id = bs.vendor_id
         LEFT JOIN LATERAL (SELECT status, expires_on FROM vendor_prequalifications
                             WHERE vendor_id = bs.vendor_id AND status <> 'pending' ORDER BY created_at DESC LIMIT 1) q ON TRUE
        WHERE bs.bid_package_id=$1 AND bs.tenant_id=$2
        ORDER BY v.name`, [packageId, tenantId]),
    tenantQuery(tenantId,
      `SELECT o.id, o.bid_submission_id, o.round, o.amount, o.notes, o.created_at
         FROM bid_offers o JOIN bid_submissions bs ON bs.id = o.bid_submission_id
        WHERE bs.bid_package_id=$1 AND o.tenant_id=$2 ORDER BY o.round`, [packageId, tenantId]),
    tenantQuery(tenantId,
      `SELECT l.id, l.bid_submission_id, l.category, l.description, l.amount
         FROM bid_leveling_items l JOIN bid_submissions bs ON bs.id = l.bid_submission_id
        WHERE bs.bid_package_id=$1 AND l.tenant_id=$2 ORDER BY l.created_at`, [packageId, tenantId]),
  ])
  if (!pkgRes.rows[0]) throw notFound('Bid package')

  const of = (rows: Row[], id: unknown) => rows.filter(r => r['bid_submission_id'] === id)
  // Withdrawn bids stay visible but take no part in the ranking.
  const leveled = new Map(levelBids(bidsRes.rows.map(r => ({
    id: String(r['id']),
    bidAmount: r['current_amount'] == null ? null : num(r['current_amount']),
    adjustments: of(levelingRes.rows, r['id']).map(l => num(l['amount'])),
    compliant: r['status'] === 'withdrawn' ? null : r['compliant'] as boolean | null,
    technicalScore: null,
  }))).map(l => [l.id, l]))

  return {
    package: pkgRes.rows[0],
    bids: bidsRes.rows.map(r => ({
      ...r,
      leveled_price: leveled.get(String(r['id']))!.leveledPrice,
      price_rank:    leveled.get(String(r['id']))!.priceRank,
      offers:   of(offersRes.rows, r['id']),
      leveling: of(levelingRes.rows, r['id']),
    })),
  }
}

export function evaluateBid(tenantId: string, submissionId: string, b: Body): Promise<Row> {
  const compliant = b.boolean('compliant')
  const notes = b.text('compliance_notes')
  if (compliant === false && !notes) throw new RuleError('Say why the bid is not compliant.', 422)
  const ranking = b.oneOf('ranking', RANKING)
  return tenantTransaction(tenantId, async client => {
    const { pkg, bid } = await lockBid(client, submissionId)
    requireOpenEvaluation(pkg, bid)
    const nowCompliant = b.has('compliant') ? compliant : bid['compliant']
    if (nowCompliant === false && b.has('compliance_notes') && !notes) throw new RuleError('Say why the bid is not compliant.', 422)
    if (ranking && nowCompliant !== true) throw new RuleError('Only a compliant bid can be preferred or runner-up.')
    if (ranking) await client.query('UPDATE bid_submissions SET ranking=NULL WHERE bid_package_id=$1 AND ranking=$2 AND id<>$3', [pkg['id'], ranking, submissionId])
    const keepRanking = nowCompliant === true
    return (await client.query(
      `UPDATE bid_submissions SET
         compliant        = CASE WHEN $2 THEN $3 ELSE compliant END,
         compliance_notes = CASE WHEN $2 OR $10 THEN $4 ELSE compliance_notes END,
         technical_score  = CASE WHEN $5 THEN $6 ELSE technical_score END,
         ranking          = CASE WHEN NOT $9 THEN NULL WHEN $7 THEN $8 ELSE ranking END
       WHERE id=$1 RETURNING *`,
      [submissionId, b.has('compliant'), compliant, notes, b.has('technical_score'), b.number('technical_score', 0, 100),
       b.has('ranking'), ranking, keepRanking, b.has('compliance_notes')])).rows[0]
  })
}

export function addLeveling(tenantId: string, submissionId: string, userId: string, b: Body): Promise<Row> {
  const values = [b.requiredOneOf('category', LEVELING), b.requiredText('description'), b.requiredNumber('amount', -1e15)]
  return tenantTransaction(tenantId, async client => {
    const { pkg, bid } = await lockBid(client, submissionId)
    requireOpenEvaluation(pkg, bid)
    return (await client.query(
      `INSERT INTO bid_leveling_items (tenant_id, bid_submission_id, category, description, amount, created_by)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`, [tenantId, submissionId, ...values, userId])).rows[0]
  })
}

export function removeLeveling(tenantId: string, submissionId: string, itemId: string, userId: string): Promise<Row> {
  return tenantTransaction(tenantId, async client => {
    const { pkg, bid } = await lockBid(client, submissionId)
    requireOpenEvaluation(pkg, bid)
    const gone = (await client.query(
      `WITH gone AS (DELETE FROM bid_leveling_items WHERE id=$1 AND bid_submission_id=$2 RETURNING *), ${logRemoval('bid_leveling_items', '$3')} SELECT id FROM gone`,
      [itemId, submissionId, userId])).rows[0]
    if (!gone) throw notFound('Leveling item')
    return gone
  })
}

/** Best-and-final offer: a new round, never an edit of an earlier one. */
export function addOffer(tenantId: string, submissionId: string, userId: string, b: Body): Promise<Row> {
  const amount = b.requiredNumber('amount', 0)
  return tenantTransaction(tenantId, async client => {
    const { pkg, bid } = await lockBid(client, submissionId)
    requireOpenEvaluation(pkg, bid)
    // A bid entered before offers were recorded has only its original amount; keep it as round 1.
    if (bid['bid_amount'] != null) await client.query(
      `INSERT INTO bid_offers (tenant_id, bid_submission_id, round, amount, created_at) VALUES ($1,$2,1,$3,$4)
       ON CONFLICT (bid_submission_id, round) DO NOTHING`, [tenantId, submissionId, bid['bid_amount'], bid['submitted_at']])
    return (await client.query(
      `INSERT INTO bid_offers (tenant_id, bid_submission_id, round, amount, notes, created_by)
       SELECT $1, $2, COALESCE(MAX(round),0)+1, $3, $4, $5 FROM bid_offers WHERE bid_submission_id=$2
       RETURNING *`, [tenantId, submissionId, amount, b.text('notes'), userId])).rows[0]
  })
}

export function withdrawBid(tenantId: string, submissionId: string, b: Body): Promise<Row> {
  const reason = b.requiredText('reason')
  return tenantTransaction(tenantId, async client => {
    const { pkg, bid } = await lockBid(client, submissionId)
    if (!['issued', 'closed'].includes(String(pkg['status'])) || bid['status'] !== 'pending') throw new RuleError('Only an undecided bid can be withdrawn.')
    return (await client.query(
      `UPDATE bid_submissions SET status='withdrawn', ranking=NULL, notes=concat_ws(E'\\n', notes, 'Withdrawn: ' || $2::text) WHERE id=$1 RETURNING *`,
      [submissionId, reason])).rows[0]
  })
}

// ─── Award ────────────────────────────────────────────────────────────────────

export interface AwardResult { subcontract: Row | null; purchaseOrder: Row | null; warnings: string[] }

export function awardBid(tenantId: string, submissionId: string, userId: string, b: Body): Promise<AwardResult> {
  const retention = b.number('retentionPct', 0, 100) ?? 10
  const start = b.date('startDate'), end = b.date('endDate')
  if (start && end && end < start) throw new RuleError('End date is before the start date.', 422)
  const poNumber = b.text('poNumber', 100)

  return tenantTransaction(tenantId, async client => {
    const { pkg, bid } = await lockBid(client, submissionId)
    if (pkg['status'] !== 'closed') throw new RuleError(pkg['status'] === 'awarded' ? 'This package has already been awarded.' : 'Close bidding before awarding.')
    if (bid['status'] !== 'pending') throw new RuleError(`This bid is ${bid['status']} and cannot be awarded.`)
    if (bid['compliant'] !== true) throw new RuleError(bid['compliant'] === false ? 'This bid was found not compliant.' : 'Record the compliance check before awarding.')
    const vendor = await usableVendor(client, String(bid['vendor_id']))

    const amount = (await client.query(`SELECT ${CURRENT_AMOUNT} AS amount FROM bid_submissions bs WHERE bs.id=$1`, [submissionId])).rows[0]?.amount
    if (amount == null) throw new RuleError('This bid has no price.')

    const warnings: string[] = []
    const prequal = (await client.query(
      `SELECT status, (expires_on < CURRENT_DATE) AS expired FROM vendor_prequalifications
        WHERE vendor_id=$1 AND status <> 'pending' ORDER BY created_at DESC LIMIT 1`, [vendor.id])).rows[0]
    if (!prequal) warnings.push(`${vendor.name} has not been prequalified.`)
    else if (prequal.status === 'rejected') warnings.push(`${vendor.name} was rejected at prequalification.`)
    else if (prequal.expired) warnings.push(`${vendor.name}'s prequalification has expired.`)

    // Locking the project serializes the per-project numbering below.
    const project = (await client.query('SELECT id, code, currency FROM projects WHERE id=$1 FOR NO KEY UPDATE', [pkg['project_id']])).rows[0]
    if (!project) throw notFound('Project')

    await client.query(`UPDATE bid_submissions SET status='accepted', reviewed_by=$2, reviewed_at=now() WHERE id=$1`, [submissionId, userId])
    await client.query(`UPDATE bid_submissions SET status='declined', reviewed_by=$3, reviewed_at=now() WHERE bid_package_id=$1 AND id<>$2 AND status='pending'`, [pkg['id'], submissionId, userId])
    await client.query(`UPDATE bid_packages SET status='awarded', awarded_at=now(), updated_at=now() WHERE id=$1`, [pkg['id']])

    if (pkg['package_type'] === 'equipment') {
      const number = poNumber ?? `${project.code}-PO-${String(num((await client.query('SELECT count(*) AS n FROM purchase_orders WHERE project_id=$1', [project.id])).rows[0].n) + 1).padStart(3, '0')}`
      const taken = (await client.query('SELECT 1 FROM purchase_orders WHERE po_number=$1', [number])).rows[0]
      if (taken) throw new RuleError(`PO number ${number} is already used. Enter another.`)
      const po = (await client.query(
        `INSERT INTO purchase_orders (tenant_id, project_id, vendor_id, po_number, title, status, currency, subtotal, total_amount,
                                      required_date, bid_submission_id, long_lead, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,'pending_approval',$6,$7,$7,$8,$9,$10,$11,$12) RETURNING *`,
        [tenantId, project.id, vendor.id, number, pkg['title'], project.currency, amount, pkg['required_on_site'], submissionId, pkg['long_lead'], pkg['scope'], userId])).rows[0]
      await createMilestones(client, tenantId, po.id, PO_MILESTONES)
      return { subcontract: null, purchaseOrder: po, warnings }
    }

    const sc = (await client.query(
      `INSERT INTO subcontracts (tenant_id, project_id, bid_package_id, bid_submission_id, vendor_id, sc_number, title, scope,
                                 contract_value, retention_pct, start_date, end_date, created_by)
       VALUES ($1,$2,$3,$4,$5, COALESCE((SELECT MAX(sc_number) FROM subcontracts WHERE tenant_id=$1 AND project_id=$2),0)+1, $6,$7,$8,$9,$10,$11,$12)
       RETURNING *`,
      [tenantId, project.id, pkg['id'], submissionId, vendor.id, pkg['title'], pkg['scope'], amount, retention, start, end, userId])).rows[0]
    return { subcontract: sc, purchaseOrder: null, warnings }
  })
}

/** The planned delivery date starts as the date the order says it is needed. */
export async function createMilestones(client: PoolClient, tenantId: string, poId: string, kinds: readonly string[]): Promise<void> {
  await client.query(
    `INSERT INTO po_milestones (tenant_id, purchase_order_id, kind, planned_date)
     SELECT $1, po.id, k, CASE WHEN k='delivered' THEN po.required_date END FROM purchase_orders po, unnest($3::text[]) k WHERE po.id=$2
     ON CONFLICT (purchase_order_id, kind) DO NOTHING`, [tenantId, poId, [...kinds]])
}

/**
 * Undo an award so the runner-up can be used. Only while nothing has been
 * committed on it: an unapproved order is cancelled here, but an approved order
 * or a live subcontract has to be ended on its own terms first.
 */
export function rescindAward(tenantId: string, packageId: string, userId: string, b: Body): Promise<Row> {
  const reason = b.requiredText('reason')
  return tenantTransaction(tenantId, async client => {
    const pkg = await lockPackage(client, packageId)
    if (pkg['status'] !== 'awarded') throw new RuleError('Only an awarded package can have its award rescinded.')
    const pos = (await client.query(
      `SELECT po.id, po.po_number, po.status::text FROM purchase_orders po JOIN bid_submissions bs ON bs.id = po.bid_submission_id
        WHERE bs.bid_package_id=$1 AND po.status <> 'cancelled' FOR UPDATE OF po`, [packageId])).rows
    const firm = pos.find(po => !['draft', 'pending_approval'].includes(po.status))
    if (firm) {
      const canCancel = ['approved', 'issued'].includes(firm.status)
      throw new RuleError(`Purchase order ${firm.po_number} is ${firm.status.replace(/_/g, ' ')}${canCancel ? '. Cancel it first.' : ', so this award cannot be rescinded.'}`)
    }
    const sc = (await client.query(
      `SELECT sc.sc_number, sc.status::text, EXISTS (SELECT 1 FROM subcontract_invoices i WHERE i.subcontract_id=sc.id AND i.status <> 'rejected') AS invoiced
         FROM subcontracts sc WHERE sc.bid_package_id=$1`, [packageId])).rows
    for (const s of sc) {
      if (s.status !== 'terminated') throw new RuleError(`Subcontract SC-${s.sc_number} is ${s.status}. Terminate it first.`)
      if (s.invoiced) throw new RuleError(`Subcontract SC-${s.sc_number} has invoices, so this award cannot be rescinded.`)
    }
    if (pos.length) await client.query(`UPDATE purchase_orders SET status='cancelled' WHERE id = ANY($1::uuid[])`, [pos.map(po => po.id)])
    await client.query(`UPDATE bid_submissions SET status='pending', reviewed_by=NULL, reviewed_at=NULL WHERE bid_package_id=$1 AND status IN ('accepted','declined')`, [packageId])
    return (await client.query(
      `UPDATE bid_packages SET status='closed', awarded_at=NULL, rescinded_reason=$2, rescinded_by=$3, rescinded_at=now(), updated_at=now()
        WHERE id=$1 RETURNING *`, [packageId, reason, userId])).rows[0]
  })
}

// ─── Vendor prequalification ──────────────────────────────────────────────────

export async function listPrequalifications(tenantId: string, vendorId: string): Promise<Row[]> {
  return (await tenantQuery(tenantId,
    `SELECT q.id, q.annual_revenue, q.bonding_capacity, q.emr, q.trir, q.years_experience, q.reference_projects,
            CASE WHEN q.status IN ('qualified','conditional') AND q.expires_on < CURRENT_DATE THEN 'expired' ELSE q.status END AS status,
            q.decision_notes, q.expires_on::text AS expires_on, q.created_at, u.display_name AS decided_by_name
       FROM vendor_prequalifications q LEFT JOIN users u ON u.id = q.decided_by
      WHERE q.vendor_id=$1 AND q.tenant_id=$2 ORDER BY q.created_at DESC`, [vendorId, tenantId])).rows
}

export function addPrequalification(tenantId: string, vendorId: string, userId: string, b: Body): Promise<Row> {
  const values = [b.number('annual_revenue', 0), b.number('bonding_capacity', 0), b.number('emr', 0, 999), b.number('trir', 0, 9999), b.integer('years_experience', 0, 500), b.text('reference_projects')]
  if (values.every(v => v == null)) throw new RuleError('Enter at least one qualification figure or reference.', 422)
  return tenantTransaction(tenantId, async client => {
    const vendor = (await client.query('SELECT id FROM vendors WHERE id=$1', [vendorId])).rows[0]
    if (!vendor) throw notFound('Vendor')
    return (await client.query(
      `INSERT INTO vendor_prequalifications (tenant_id, vendor_id, annual_revenue, bonding_capacity, emr, trir, years_experience, reference_projects, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`, [tenantId, vendorId, ...values, userId])).rows[0]
  })
}

export function decidePrequalification(tenantId: string, id: string, userId: string, b: Body): Promise<Row> {
  const decision = b.requiredOneOf('decision', ['qualified', 'conditional', 'rejected'] as const)
  const notes = b.text('decision_notes'), expires = b.date('expires_on')
  if (decision !== 'qualified' && !notes) throw new RuleError('Give the conditions or the reason.', 422)
  if (decision !== 'rejected' && (!expires || expires <= today())) throw new RuleError('Give a future expiry date, so the qualification is reviewed again.', 422)
  return tenantTransaction(tenantId, async client => {
    const row = (await client.query(
      `UPDATE vendor_prequalifications SET status=$2, decision_notes=$3, expires_on=$4, decided_by=$5, decided_at=now()
        WHERE id=$1 AND status='pending' RETURNING *`, [id, decision, notes, decision === 'rejected' ? null : expires, userId])).rows[0]
    if (!row) throw new RuleError('This prequalification does not exist or has already been decided.')
    if (decision === 'qualified') await client.query(`UPDATE vendors SET status='qualified' WHERE id=$1 AND status='prospect'`, [row.vendor_id])
    return row
  })
}
