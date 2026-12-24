/**
 * Denver Engineering — our own bid, from opportunity to notice to proceed.
 *
 *   draft ─ request review ─ approve ─ submit ─ (clarify, offer again) ─ award ─ notice to proceed
 *
 * The internal review approves a price together with its margin and contingency.
 * Changing any of them clears the approval, so the price submitted, and the bid
 * awarded, is always the one reviewed. The client may sign at another figure: the
 * award records it and says so. The award turns the bid into a live project, with
 * its budget taken from the approved estimate, in one transaction.
 */
import type { PoolClient } from 'pg'
import { tenantQuery, tenantTransaction } from '../../db/pool'
import { syncMembershipsForNewProject, findGrantableUser } from '../projects/projectMembershipService'
import { type Body, RuleError, notFound, num, isFuture } from '../epc/common'

type Row = Record<string, unknown>

export const DRAFT_STAGES     = ['opportunity', 'prequalification', 'rfp_received', 'estimating'] as const
export const SUBMITTED_STAGES = ['submitted', 'clarification', 'best_and_final', 'preferred_bidder', 'negotiation'] as const
const LOG_KINDS = ['prequalification', 'rfp', 'addendum', 'clarification', 'exception', 'negotiation'] as const
const CONTRACT_TYPES = ['lump_sum', 'reimbursable', 'unit_rate', 'gmp', 'ep', 'epc', 'epcm'] as const

/** NUMERIC columns arrive as text, so 18 and "18.00" are the same figure. */
const differs = (next: number | null, stored: unknown): boolean => next !== (stored == null ? null : Number(stored))

async function lockProposal(client: PoolClient, id: string): Promise<Row> {
  const p = (await client.query('SELECT * FROM proposals WHERE id=$1 FOR UPDATE', [id])).rows[0]
  if (!p) throw notFound('Proposal')
  return p
}

/**
 * The reviewed figures have changed, so the review no longer stands. Called in
 * the same transaction as every write to price, margin, contingency, estimate or risks.
 */
export async function clearReview(client: PoolClient, proposalId: string): Promise<void> {
  await client.query(
    `UPDATE proposals SET review_status='not_requested', reviewed_by=NULL, reviewed_at=NULL,
            bid_stage = CASE WHEN bid_stage='internal_review' THEN 'estimating' ELSE bid_stage END, updated_at=now()
      WHERE id=$1 AND review_status <> 'not_requested'`, [proposalId])
}

// ─── Read ─────────────────────────────────────────────────────────────────────

export async function getBid(tenantId: string, id: string): Promise<Row> {
  const [p, log, offers] = await Promise.all([
    tenantQuery(tenantId,
      `SELECT p.id, p.status::text, p.estimated_value, p.bid_stage, p.estimate_id, p.contingency_pct, p.margin_pct, p.risk_summary,
              p.review_status, p.review_notes, p.reviewed_at, u.display_name AS reviewed_by_name,
              p.bid_bond_required, p.bid_bond_amount, p.bid_bond_reference, p.bid_bond_expiry::text AS bid_bond_expiry,
              p.award_reference, p.contract_value, p.awarded_at, p.ntp_date::text AS ntp_date,
              e.name AS estimate_name, e.status::text AS estimate_status, e.total_cost AS estimate_cost,
              pr.id AS project_id, pr.code AS project_code, pr.name AS project_name
         FROM proposals p
         LEFT JOIN users u ON u.id = p.reviewed_by
         LEFT JOIN estimates e ON e.id = p.estimate_id
         LEFT JOIN projects pr ON pr.source_proposal_id = p.id
        WHERE p.id=$1 AND p.tenant_id=$2`, [id, tenantId]),
    tenantQuery(tenantId,
      `SELECT id, kind, reference, subject, detail, response, due_date::text AS due_date, status, created_at
         FROM proposal_log WHERE proposal_id=$1 AND tenant_id=$2 ORDER BY created_at DESC`, [id, tenantId]),
    tenantQuery(tenantId,
      `SELECT id, round, amount, notes, created_at FROM proposal_offers WHERE proposal_id=$1 AND tenant_id=$2 ORDER BY round`, [id, tenantId]),
  ])
  if (!p.rows[0]) throw notFound('Proposal')
  return { ...p.rows[0], log: log.rows, offers: offers.rows }
}

// ─── Working the bid ──────────────────────────────────────────────────────────

/** Bid basis: estimate, margin, contingency, risks and bid bond. */
export function updateBid(tenantId: string, id: string, b: Body): Promise<Row> {
  return tenantTransaction(tenantId, async client => {
    const p = await lockProposal(client, id)
    if (p['status'] !== 'draft' && p['status'] !== 'submitted') throw new RuleError(`This bid is ${String(p['status']).replace('_', ' ')} and can no longer change.`)
    const sets: string[] = [], vals: unknown[] = [id]
    const set = (col: string, v: unknown) => { vals.push(v); sets.push(`${col}=$${vals.length}`) }
    // The form sends every field it shows, so what was reviewed is compared by value, not by presence.
    const changed = {
      estimate_id:     b.has('estimate_id')     && b.uuid('estimate_id') !== p['estimate_id'],
      margin_pct:      b.has('margin_pct')      && differs(b.number('margin_pct', -100, 100), p['margin_pct']),
      contingency_pct: b.has('contingency_pct') && differs(b.number('contingency_pct', 0, 100), p['contingency_pct']),
      risk_summary:    b.has('risk_summary')    && b.text('risk_summary', 10_000) !== p['risk_summary'],
    }

    const priced = changed.estimate_id || changed.margin_pct || changed.contingency_pct
    // Bids submitted before the review existed have no margin or contingency and could never pass one if these were locked,
    // so a figure nobody recorded can still be filled in. The linked estimate is our cost, not the price we offered.
    const repriced = (changed.margin_pct && p['margin_pct'] != null) || (changed.contingency_pct && p['contingency_pct'] != null)
    if (repriced && p['status'] !== 'draft') throw new RuleError('The bid has been submitted. A new price goes in as a best-and-final offer.')
    if (b.has('estimate_id')) {
      const estimateId = b.uuid('estimate_id')
      if (estimateId) {
        const e = (await client.query('SELECT project_id FROM estimates WHERE id=$1', [estimateId])).rows[0]
        if (!e) throw notFound('Estimate')
        if (e.project_id) throw new RuleError('That estimate belongs to an existing project. Use one that is not assigned to a project.')
      }
      set('estimate_id', estimateId)
    }
    if (b.has('margin_pct'))         set('margin_pct', b.number('margin_pct', -100, 100))
    if (b.has('contingency_pct'))    set('contingency_pct', b.number('contingency_pct', 0, 100))
    if (b.has('risk_summary'))       set('risk_summary', b.text('risk_summary', 10_000))
    if (b.has('bid_bond_required'))  set('bid_bond_required', b.boolean('bid_bond_required') ?? false)
    if (b.has('bid_bond_amount'))    set('bid_bond_amount', b.number('bid_bond_amount', 0))
    if (b.has('bid_bond_reference')) set('bid_bond_reference', b.text('bid_bond_reference', 255))
    if (b.has('bid_bond_expiry'))    set('bid_bond_expiry', b.date('bid_bond_expiry'))
    if (!sets.length) throw new RuleError('Nothing to change.', 422)
    await client.query(`UPDATE proposals SET ${sets.join(', ')}, updated_at=now() WHERE id=$1`, vals)
    if (priced || changed.risk_summary) await clearReview(client, id)
    return { id }
  })
}

/** Stages the team moves by hand. Review, submission and award set their own. */
export function moveStage(tenantId: string, id: string, b: Body): Promise<Row> {
  const stage = b.requiredOneOf('stage', [...DRAFT_STAGES, ...SUBMITTED_STAGES])
  return tenantTransaction(tenantId, async client => {
    const p = await lockProposal(client, id)
    const allowed: readonly string[] = p['status'] === 'draft' ? DRAFT_STAGES : p['status'] === 'submitted' ? SUBMITTED_STAGES : []
    if (!allowed.includes(stage)) throw new RuleError(`A bid that is ${String(p['status']).replace('_', ' ')} cannot move to "${stage.replace(/_/g, ' ')}".`)
    if (p['bid_stage'] === 'internal_review' && p['review_status'] === 'pending') throw new RuleError('The bid is waiting for its internal review.')
    await client.query('UPDATE proposals SET bid_stage=$2, updated_at=now() WHERE id=$1', [id, stage])
    return { id, bid_stage: stage }
  })
}

export function addLogEntry(tenantId: string, id: string, userId: string, b: Body): Promise<Row> {
  const values = [b.requiredOneOf('kind', LOG_KINDS), b.text('reference', 255), b.requiredText('subject', 500), b.text('detail', 10_000), b.date('due_date')]
  return tenantTransaction(tenantId, async client => {
    await lockProposal(client, id)
    return (await client.query(
      `INSERT INTO proposal_log (tenant_id, proposal_id, kind, reference, subject, detail, due_date, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`, [tenantId, id, ...values, userId])).rows[0]
  })
}

export async function answerLogEntry(tenantId: string, id: string, entryId: string, b: Body): Promise<Row> {
  const row = (await tenantQuery(tenantId,
    `UPDATE proposal_log SET response=$4, status='closed', updated_at=now()
      WHERE id=$2 AND proposal_id=$1 AND tenant_id=$3 AND status='open' RETURNING *`,
    [id, entryId, tenantId, b.requiredText('response', 10_000)])).rows[0]
  if (!row) throw new RuleError('This entry does not exist or is already closed.')
  return row
}

// ─── Internal review ──────────────────────────────────────────────────────────

export function requestReview(tenantId: string, id: string): Promise<Row> {
  return tenantTransaction(tenantId, async client => {
    const p = await lockProposal(client, id)
    if (p['status'] !== 'draft' && p['status'] !== 'submitted') throw new RuleError('Only an open bid can be reviewed.')
    if (p['review_status'] === 'pending' || p['review_status'] === 'approved') throw new RuleError(`The review is already ${p['review_status']}.`)
    const missing = [
      num(p['estimated_value']) > 0 ? null : 'a price',
      p['margin_pct'] == null ? 'a margin' : null,
      p['contingency_pct'] == null ? 'a contingency' : null,
      p['risk_summary'] ? null : 'a risk summary',
    ].filter(Boolean)
    if (missing.length) throw new RuleError(`Enter ${missing.join(', ')} before asking for the review.`)
    await client.query(
      `UPDATE proposals SET review_status='pending', review_notes=NULL,
              bid_stage = CASE WHEN status='draft' THEN 'internal_review' ELSE bid_stage END, updated_at=now() WHERE id=$1`, [id])
    return { id, review_status: 'pending' }
  })
}

export async function decideReview(tenantId: string, id: string, userId: string, b: Body): Promise<Row> {
  const decision = b.requiredOneOf('decision', ['approved', 'rejected'] as const), notes = b.text('notes')
  if (decision === 'rejected' && !notes) throw new RuleError('Say what has to change.', 422)
  const row = (await tenantQuery(tenantId,
    `UPDATE proposals SET review_status=$3, review_notes=$4, reviewed_by=$5, reviewed_at=now(),
            bid_stage = CASE WHEN $6 AND bid_stage='internal_review' THEN 'estimating' ELSE bid_stage END, updated_at=now()
      WHERE id=$1 AND tenant_id=$2 AND review_status='pending' AND status IN ('draft','submitted')
      RETURNING id, review_status`, [id, tenantId, decision, notes, userId, decision === 'rejected'])).rows[0]
  if (!row) throw new RuleError('This bid is not waiting for a review.')
  return row
}

export function submitBid(tenantId: string, id: string, userId: string): Promise<Row> {
  return tenantTransaction(tenantId, async client => {
    const p = await lockProposal(client, id)
    if (p['status'] !== 'draft') throw new RuleError(`This bid is already ${String(p['status']).replace('_', ' ')}.`)
    if (p['review_status'] !== 'approved') throw new RuleError('The bid needs an approved internal review before it can be submitted.')
    if (p['bid_bond_required'] && !p['bid_bond_reference']) throw new RuleError('This bid requires a bid bond. Enter its reference first.')
    await client.query(
      `INSERT INTO proposal_offers (tenant_id, proposal_id, round, amount, notes, created_by) VALUES ($1,$2,1,$3,'Submitted price',$4)
       ON CONFLICT (proposal_id, round) DO NOTHING`, [tenantId, id, p['estimated_value'], userId])
    await client.query(`UPDATE proposals SET status='submitted', bid_stage='submitted', submitted_date=CURRENT_DATE, updated_at=now() WHERE id=$1`, [id])
    return { id, status: 'submitted' }
  })
}

/** A best-and-final offer is a new price, so it goes back through the review. */
export function addOffer(tenantId: string, id: string, userId: string, b: Body): Promise<Row> {
  const amount = b.requiredNumber('amount', 0.01), margin = b.number('margin_pct', -100, 100)
  return tenantTransaction(tenantId, async client => {
    const p = await lockProposal(client, id)
    if (p['status'] !== 'submitted') throw new RuleError('A new offer can only follow a submitted bid.')
    await client.query(
      `INSERT INTO proposal_offers (tenant_id, proposal_id, round, amount, notes) VALUES ($1,$2,1,$3,'Submitted price')
       ON CONFLICT (proposal_id, round) DO NOTHING`, [tenantId, id, p['estimated_value']])
    const offer = (await client.query(
      `INSERT INTO proposal_offers (tenant_id, proposal_id, round, amount, notes, created_by)
       SELECT $1,$2,MAX(round)+1,$3,$4,$5 FROM proposal_offers WHERE proposal_id=$2 RETURNING *`, [tenantId, id, amount, b.text('notes'), userId])).rows[0]
    await client.query(`UPDATE proposals SET estimated_value=$2, margin_pct=COALESCE($3, margin_pct), bid_stage='best_and_final', updated_at=now() WHERE id=$1`, [id, amount, margin])
    await clearReview(client, id)
    return offer
  })
}

// ─── Award ────────────────────────────────────────────────────────────────────

export async function awardProposal(tenantId: string, id: string, userId: string, b: Body): Promise<Row> {
  const code = b.requiredText('project_code', 50), reference = b.requiredText('award_reference', 255)
  const contractType = b.oneOf('contract_type', CONTRACT_TYPES)
  const start = b.date('planned_start'), finish = b.date('planned_finish')
  const manager = b.uuid('project_manager'), engineer = b.uuid('lead_engineer')
  if (start && finish && finish < start) throw new RuleError('Planned finish is before planned start.', 422)
  for (const [who, uid] of [['Project manager', manager], ['Lead engineer', engineer]] as const) {
    if (uid && !(await findGrantableUser(tenantId, uid))?.isActive) throw new RuleError(`${who} is not an active user.`, 422)
  }

  return tenantTransaction(tenantId, async client => {
    const p = await lockProposal(client, id)
    const linked = (await client.query('SELECT id, code FROM projects WHERE source_proposal_id=$1', [id])).rows[0]
    if (linked) throw new RuleError(`This bid was already awarded as project ${linked.code}.`)
    // Bids marked won before awards created projects have no project and predate the review; they can still be converted.
    if (p['status'] === 'submitted') {
      if (p['review_status'] !== 'approved') throw new RuleError('The current price has not passed the internal review.')
    } else if (p['status'] !== 'won') throw new RuleError('Only a submitted bid can be awarded.')

    if ((await client.query('SELECT 1 FROM projects WHERE code=$1', [code])).rows[0]) throw new RuleError(`Project code ${code} is already used.`)

    const contractValue = b.number('contract_value', 0) ?? num(p['estimated_value'])
    const estimate = p['estimate_id'] ? (await client.query('SELECT * FROM estimates WHERE id=$1 FOR UPDATE', [p['estimate_id']])).rows[0] : null
    if (estimate && estimate.status !== 'approved') throw new RuleError('Approve the linked estimate first: it becomes the project budget.')
    if (estimate && (estimate.project_id || (await client.query('SELECT 1 FROM proposals WHERE estimate_id=$1 AND id<>$2 AND awarded_at IS NOT NULL', [estimate.id, id])).rows[0])) {
      throw new RuleError('The linked estimate already belongs to another project. Link another one to this bid.')
    }

    const project = (await client.query(
      `INSERT INTO projects (tenant_id, code, name, client_name, status, contract_type, currency, budget, contingency_pct, planned_start, planned_finish,
                             project_manager, lead_engineer, source_proposal_id, created_by)
       VALUES ($1,$2,$3,$4,'planning',$5,$6,$7,COALESCE($8::numeric,10),$9,$10,$11,$12,$13,$14) RETURNING id, code, name, budget`,
      [tenantId, code, String(p['title']).slice(0, 255), String(p['client_name']).slice(0, 255), contractType, estimate?.currency?.slice(0, 3) ?? 'USD',
       estimate ? estimate.total_cost : null, estimate?.contingency_pct ?? p['contingency_pct'], start, finish, manager, engineer, id, userId])).rows[0]
    await syncMembershipsForNewProject(client, { tenantId, projectId: project.id, createdBy: userId, projectManager: manager, leadEngineer: engineer })

    const warnings: string[] = []
    if (estimate) await budgetFromEstimate(client, tenantId, project.id, estimate, userId)
    else warnings.push('No estimate is linked, so the project has no budget yet.')
    if (p['status'] === 'submitted' && contractValue !== num(p['estimated_value'])) {
      warnings.push(`The contract value differs from the reviewed price of ${num(p['estimated_value']).toLocaleString('en-US')}.`)
    }

    await client.query(
      `UPDATE proposals SET status='won', bid_stage='awarded', decided_date=COALESCE(decided_date, CURRENT_DATE), probability_pct=100,
              award_reference=$2, contract_value=$3, awarded_at=now(), updated_at=now() WHERE id=$1`, [id, reference, contractValue])
    return { project, warnings }
  })
}

/** Budget = every estimate line plus the contingency, so it adds up to the estimate's total cost. */
async function budgetFromEstimate(client: PoolClient, tenantId: string, projectId: string, e: Row, userId: string): Promise<void> {
  const budget = (await client.query(
    `INSERT INTO budgets (tenant_id, project_id, name, currency, original_total, revised_total, forecast_total, baseline_date, created_by)
     VALUES ($1,$2,$3,$4,$5,$5,$5,CURRENT_DATE,$6) RETURNING id`,
    [tenantId, projectId, `From estimate: ${e['name']}`.slice(0, 200), String(e['currency']).slice(0, 10), e['total_cost'], userId])).rows[0]
  await client.query(
    `INSERT INTO budget_items (tenant_id, budget_id, cost_code, description, category, unit, qty, unit_cost, original_amount, revised_amount, forecast_amount, notes, sort_order)
     SELECT $1, $2, COALESCE(left(nullif(trim(csi_section),''),40),'UNCODED'), left(description,500), 'estimate', left(unit,20), quantity,
            unit_material+unit_labor+unit_equipment, line_total, line_total, line_total,
            CASE WHEN length(description) > 500 OR length(unit) > 20 THEN concat(description, ' [', unit, ']') END,
            row_number() OVER (ORDER BY sort_order, created_at) * 10
       FROM estimate_lines WHERE estimate_id=$3`, [tenantId, budget.id, e['id']])
  if (num(e['contingency_amount']) > 0) await client.query(
    `INSERT INTO budget_items (tenant_id, budget_id, cost_code, description, category, unit, qty, unit_cost, original_amount, revised_amount, forecast_amount, sort_order)
     VALUES ($1,$2,'CONTINGENCY',$3,'contingency','LS',1,$4,$4,$4,$4,1000000)`,
    [tenantId, budget.id, `Contingency (${num(e['contingency_pct'])}%)`, e['contingency_amount']])
}

/** Starts the work. Missing cover is a warning, because some contracts allow it to follow. */
export function noticeToProceed(tenantId: string, id: string, b: Body): Promise<Row> {
  const date = b.requiredDate('ntp_date')
  if (isFuture(date)) throw new RuleError('Record the notice once it has been given; the date cannot be in the future.', 422)
  return tenantTransaction(tenantId, async client => {
    const p = await lockProposal(client, id)
    if (p['ntp_date']) throw new RuleError('The notice to proceed is already recorded.')
    const project = (await client.query('SELECT id, status::text FROM projects WHERE source_proposal_id=$1 FOR UPDATE', [id])).rows[0]
    if (!project) throw new RuleError('Award the bid first.')
    if (project.status !== 'planning') throw new RuleError(`The project is ${project.status.replace('_', ' ')}, so it cannot be started from here.`)
    const cover = (await client.query(
      `SELECT bool_or(kind='performance_bond') AS bond, bool_or(kind LIKE 'insurance%') AS insurance FROM project_securities
        WHERE project_id=$1 AND released_at IS NULL AND effective_date <= $2 AND (expiry_date IS NULL OR expiry_date >= $2)`, [project.id, date])).rows[0]
    await client.query('UPDATE proposals SET ntp_date=$2, updated_at=now() WHERE id=$1', [id, date])
    await client.query(`UPDATE projects SET status='active', actual_start=COALESCE(actual_start,$2) WHERE id=$1`, [project.id, date])
    return {
      project_id: project.id, ntp_date: date,
      warnings: [
        cover?.bond      ? null : 'No active performance bond is recorded for this project.',
        cover?.insurance ? null : 'No active insurance is recorded for this project.',
      ].filter(Boolean),
    }
  })
}
