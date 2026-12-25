/**
 * Denver Engineering — job hazard analyses, permits to work, toolbox talks.
 *
 * Approving a JHA and issuing a permit let work start, so both are frozen from
 * then on: a change means a new record, not an edit of the one people signed.
 */
import { randomUUID } from 'node:crypto'
import { tenantQuery, tenantTransaction } from '../../db/pool'
import { type Body, RuleError, notFound, logRemoval } from '../epc/common'

type Row = Record<string, unknown>

const PERMIT_TYPES = ['hot_work', 'confined_space', 'excavation', 'work_at_height', 'electrical_isolation', 'lifting', 'general'] as const

// ─── JHAs ─────────────────────────────────────────────────────────────────────

export async function listJhas(tenantId: string, projectId: string): Promise<Row[]> {
  return (await tenantQuery(tenantId,
    `SELECT j.id, j.task, j.location, j.work_date::text AS work_date, j.supervisor, j.steps, j.status, j.approved_at, u.display_name AS approved_by_name
       FROM jhas j LEFT JOIN users u ON u.id = j.approved_by
      WHERE j.tenant_id=$1 AND j.project_id=$2 ORDER BY j.work_date DESC NULLS LAST, j.created_at DESC`, [tenantId, projectId])).rows
}

export async function createJha(tenantId: string, projectId: string, userId: string, b: Body): Promise<Row> {
  return (await tenantQuery(tenantId,
    `INSERT INTO jhas (tenant_id, project_id, task, location, work_date, supervisor, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [tenantId, projectId, b.requiredText('task', 255), b.text('location', 255), b.date('work_date'), b.text('supervisor', 255), userId])).rows[0]!
}

/** Adds one step: what is done, what could go wrong, and what controls it. */
export async function addJhaStep(tenantId: string, id: string, b: Body): Promise<Row> {
  const step = { id: randomUUID(), step: b.requiredText('step', 1000), hazard: b.requiredText('hazard', 1000), control: b.requiredText('control', 1000) }
  const row = (await tenantQuery(tenantId,
    `UPDATE jhas SET steps = steps || $3::jsonb, updated_at=now() WHERE id=$1 AND tenant_id=$2 AND status='draft' RETURNING *`,
    [id, tenantId, JSON.stringify([step])])).rows[0]
  if (!row) throw new RuleError('An approved JHA cannot change. Create a new one.')
  return row
}

export async function removeJhaStep(tenantId: string, id: string, stepId: string, userId: string): Promise<Row> {
  const row = (await tenantQuery(tenantId,
    `WITH old AS (SELECT id, steps FROM jhas WHERE id=$1 AND tenant_id=$2 AND status='draft' FOR UPDATE),
          logged AS (INSERT INTO audit_log (tenant_id, user_id, action, resource, resource_id, old_data)
                     SELECT $2::uuid, $4::uuid, 'delete'::audit_action, 'jha_steps', old.id, s FROM old, jsonb_array_elements(old.steps) s WHERE s->>'id' = $3)
     UPDATE jhas j SET updated_at=now(),
            steps = (SELECT COALESCE(jsonb_agg(s ORDER BY n), '[]'::jsonb) FROM jsonb_array_elements(old.steps) WITH ORDINALITY AS x(s, n) WHERE s->>'id' IS DISTINCT FROM $3)
       FROM old WHERE j.id=old.id RETURNING j.*`, [id, tenantId, stepId, userId])).rows[0]
  if (!row) throw new RuleError('An approved JHA cannot change. Create a new one.')
  return row
}

export async function approveJha(tenantId: string, id: string, userId: string): Promise<Row> {
  const row = (await tenantQuery(tenantId,
    `UPDATE jhas SET status='approved', approved_by=$3, approved_at=now(), updated_at=now()
      WHERE id=$1 AND tenant_id=$2 AND status='draft' AND jsonb_array_length(steps) > 0 RETURNING *`, [id, tenantId, userId])).rows[0]
  if (!row) throw new RuleError('Only a draft JHA with at least one step can be approved.')
  return row
}

// ─── Permits to work ──────────────────────────────────────────────────────────

/** `expired` is derived: an issued permit past its end time no longer authorizes work, but still has to be closed. */
export async function listPermits(tenantId: string, projectId: string): Promise<Row[]> {
  return (await tenantQuery(tenantId,
    `SELECT w.id, w.permit_no, w.permit_type, w.description, w.location, w.holder, w.precautions, w.valid_from, w.valid_to, w.jha_id, j.task AS jha_task,
            CASE WHEN w.status='issued' AND w.valid_to < now() THEN 'expired' ELSE w.status END AS status, u.display_name AS decided_by_name
       FROM work_permits w LEFT JOIN jhas j ON j.id = w.jha_id LEFT JOIN users u ON u.id = w.decided_by
      WHERE w.tenant_id=$1 AND w.project_id=$2 ORDER BY w.permit_no DESC`, [tenantId, projectId])).rows
}

export function requestPermit(tenantId: string, projectId: string, userId: string, b: Body): Promise<Row> {
  const from = b.timestamp('valid_from'), to = b.timestamp('valid_to'), jhaId = b.requiredUuid('jha_id')
  if (to <= from) throw new RuleError('The permit must end after it starts.', 422)
  const values = [b.requiredOneOf('permit_type', PERMIT_TYPES), b.requiredText('description'), b.requiredText('location', 255), b.requiredText('holder', 255), b.text('precautions')]
  return tenantTransaction(tenantId, async client => {
    // Locking the project serializes permit numbering.
    if (!(await client.query('SELECT 1 FROM projects WHERE id=$1 FOR NO KEY UPDATE', [projectId])).rows[0]) throw notFound('Project')
    if (!(await client.query('SELECT 1 FROM jhas WHERE id=$1 AND project_id=$2', [jhaId, projectId])).rows[0]) throw notFound('JHA')
    return (await client.query(
      `INSERT INTO work_permits (tenant_id, project_id, permit_no, permit_type, description, location, holder, precautions, valid_from, valid_to, jha_id, created_by)
       VALUES ($1,$2,(SELECT COALESCE(MAX(permit_no),0)+1 FROM work_permits WHERE project_id=$2),$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [tenantId, projectId, ...values, from, to, jhaId, userId])).rows[0]
  })
}

export function decidePermit(tenantId: string, id: string, userId: string, issue: boolean): Promise<Row> {
  return tenantTransaction(tenantId, async client => {
    const w = (await client.query('SELECT status, jha_id, valid_to < now() AS over FROM work_permits WHERE id=$1 FOR UPDATE', [id])).rows[0]
    if (!w) throw notFound('Permit')
    if (w.status !== 'requested') throw new RuleError(`This permit has already been ${w.status}.`)
    if (issue) {
      if (w.over) throw new RuleError('This permit\'s time window has passed. Request a new one.')
      const jha = w.jha_id ? (await client.query('SELECT status FROM jhas WHERE id=$1', [w.jha_id])).rows[0] : null
      if (jha?.status !== 'approved') throw new RuleError('Approve the linked JHA before issuing the permit.')
    }
    return (await client.query(`UPDATE work_permits SET status=$2, decided_by=$3, decided_at=now() WHERE id=$1 RETURNING *`, [id, issue ? 'issued' : 'rejected', userId])).rows[0]
  })
}

export async function closePermit(tenantId: string, id: string, userId: string): Promise<Row> {
  const row = (await tenantQuery(tenantId,
    `UPDATE work_permits SET status='closed', closed_by=$3, closed_at=now() WHERE id=$1 AND tenant_id=$2 AND status='issued' RETURNING *`, [id, tenantId, userId])).rows[0]
  if (!row) throw new RuleError('Only an issued permit can be closed.')
  return row
}

// ─── Toolbox talks ────────────────────────────────────────────────────────────

export async function listTalks(tenantId: string, projectId: string): Promise<Row[]> {
  return (await tenantQuery(tenantId,
    `SELECT id, topic, held_on::text AS held_on, presenter, attendee_count, attendees, notes
       FROM toolbox_talks WHERE tenant_id=$1 AND project_id=$2 ORDER BY held_on DESC, created_at DESC`, [tenantId, projectId])).rows
}

export async function recordTalk(tenantId: string, projectId: string, userId: string, b: Body): Promise<Row> {
  const count = b.integer('attendee_count', 1, 10_000)
  if (count == null) throw new RuleError('attendee count is required.', 422)
  return (await tenantQuery(tenantId,
    `INSERT INTO toolbox_talks (tenant_id, project_id, topic, held_on, presenter, attendee_count, attendees, notes, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
    [tenantId, projectId, b.requiredText('topic', 255), b.requiredDate('held_on'), b.requiredText('presenter', 255), count, b.text('attendees'), b.text('notes'), userId])).rows[0]!
}

/** A talk is evidence of who was told what, so taking one away needs safety approval. */
export const removeTalk = async (tenantId: string, id: string, userId: string): Promise<Row> =>
  (await tenantQuery(tenantId,
    `WITH gone AS (DELETE FROM toolbox_talks WHERE id=$1 AND tenant_id=$2 RETURNING *), ${logRemoval('toolbox_talks', '$3')} SELECT id FROM gone`,
    [id, tenantId, userId])).rows[0]!
