/**
 * Denver Engineering — HAZOP studies and drawing release.
 *
 * A deviation that carries a recommendation stays open until someone with
 * engineering approval records how it was resolved. While any is open, no
 * drawing on the project can be issued for construction.
 */
import { tenantQuery, tenantTransaction } from '../../db/pool'
import { type Body, RuleError, notFound } from '../epc/common'

type Row = Record<string, unknown>

const PARAMETERS = ['flow', 'pressure', 'temperature', 'level', 'composition', 'reaction', 'maintenance', 'other'] as const
const DEVIATIONS = ['no', 'more', 'less', 'reverse', 'as_well_as', 'part_of', 'other_than'] as const
const ISSUE_STATUSES = ['issued_for_review', 'issued_for_approval', 'issued_for_construction', 'as_built'] as const

/** $1 tenant, $2 project. A deviation without a recommendation needs no action. */
export const OPEN_HAZOP_SQL =
  `SELECT count(*) c FROM hazop_items i JOIN hazop_studies s ON s.id = i.study_id
    WHERE i.tenant_id=$1 AND s.project_id=$2 AND i.status='open' AND i.recommendation IS NOT NULL`

export async function listStudies(tenantId: string, projectId: string): Promise<Row[]> {
  return (await tenantQuery(tenantId,
    `SELECT s.id, s.title, s.study_date::text AS study_date, s.facilitator, s.participants, s.created_at,
            count(i.id)::int AS item_count,
            count(i.id) FILTER (WHERE i.status='open' AND i.recommendation IS NOT NULL)::int AS open_recommendations
       FROM hazop_studies s LEFT JOIN hazop_items i ON i.study_id = s.id
      WHERE s.tenant_id=$1 AND s.project_id=$2 GROUP BY s.id ORDER BY s.created_at DESC`, [tenantId, projectId])).rows
}

export async function createStudy(tenantId: string, projectId: string, userId: string, b: Body): Promise<Row> {
  return (await tenantQuery(tenantId,
    `INSERT INTO hazop_studies (tenant_id, project_id, title, study_date, facilitator, participants, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [tenantId, projectId, b.requiredText('title', 255), b.date('study_date'), b.text('facilitator', 255), b.text('participants'), userId])).rows[0]!
}

export async function listItems(tenantId: string, studyId: string): Promise<Row[]> {
  return (await tenantQuery(tenantId,
    `SELECT id, node, parameter, deviation, cause, consequence, safeguards, severity, likelihood, recommendation, action_owner,
            due_date::text AS due_date, resolution, closed_at,
            CASE WHEN recommendation IS NULL THEN 'no_action' ELSE status END AS status
       FROM hazop_items WHERE study_id=$1 AND tenant_id=$2 ORDER BY node, created_at`, [studyId, tenantId])).rows
}

export async function addItem(tenantId: string, studyId: string, userId: string, b: Body): Promise<Row> {
  return (await tenantQuery(tenantId,
    `INSERT INTO hazop_items (tenant_id, study_id, node, parameter, deviation, cause, consequence, safeguards, severity, likelihood, recommendation, action_owner, due_date, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`,
    [tenantId, studyId, b.requiredText('node', 255), b.requiredOneOf('parameter', PARAMETERS), b.requiredOneOf('deviation', DEVIATIONS),
     b.requiredText('cause'), b.requiredText('consequence'), b.text('safeguards'), b.requiredNumber('severity', 1, 5), b.requiredNumber('likelihood', 1, 5),
     b.text('recommendation'), b.text('action_owner', 255), b.date('due_date'), userId])).rows[0]!
}

/** Who and when may change; the finding and its recommendation may not. A wrong one is closed with the reason. */
export async function reassignItem(tenantId: string, id: string, b: Body): Promise<Row> {
  const row = (await tenantQuery(tenantId,
    `UPDATE hazop_items SET action_owner=COALESCE($3, action_owner), due_date=COALESCE($4, due_date), updated_at=now()
      WHERE id=$1 AND tenant_id=$2 AND status='open' RETURNING id, action_owner, due_date::text AS due_date`,
    [id, tenantId, b.text('action_owner', 255), b.date('due_date')])).rows[0]
  if (!row) throw new RuleError('This recommendation is already closed.')
  return row
}

export async function closeItem(tenantId: string, id: string, userId: string, b: Body): Promise<Row> {
  const row = (await tenantQuery(tenantId,
    `UPDATE hazop_items SET status='closed', resolution=$3, closed_by=$4, closed_at=now(), updated_at=now()
      WHERE id=$1 AND tenant_id=$2 AND status='open' AND recommendation IS NOT NULL RETURNING id, status, resolution`,
    [id, tenantId, b.requiredText('resolution'), userId])).rows[0]
  if (!row) throw new RuleError('There is no open recommendation to close here.')
  return row
}

/** Release the current revision. Recording an as-built requires that it was built from. */
export function issueDrawing(tenantId: string, id: string, userId: string, b: Body): Promise<Row> {
  const status = b.requiredOneOf('issue_status', ISSUE_STATUSES)
  return tenantTransaction(tenantId, async client => {
    const d = (await client.query('SELECT project_id, issue_status FROM drawings WHERE id=$1 FOR UPDATE', [id])).rows[0]
    if (!d) throw notFound('Drawing')
    if (d.issue_status === status) throw new RuleError(`This revision is already ${status.replace(/_/g, ' ')}.`)
    if (d.issue_status === 'issued_for_construction' && status !== 'as_built') throw new RuleError('This revision is issued for construction. Add a new revision to change it.')
    if (d.issue_status === 'as_built') throw new RuleError('This revision is recorded as built. Add a new revision to change it.')
    if (status === 'as_built' && d.issue_status !== 'issued_for_construction') throw new RuleError('Only a drawing issued for construction can become an as-built.')
    if (status === 'issued_for_construction') {
      const open = Number((await client.query(OPEN_HAZOP_SQL, [tenantId, d.project_id])).rows[0].c)
      if (open) throw new RuleError(`${open} HAZOP recommendation${open === 1 ? ' is' : 's are'} still open on this project. Close ${open === 1 ? 'it' : 'them'} first.`)
    }
    return (await client.query(
      `UPDATE drawings SET issue_status=$2::text, issued_by=$3::uuid, issued_at=now(), updated_at=now(),
              releases = releases || jsonb_build_object('rev', current_rev, 'status', $2::text, 'by', $3::uuid, 'at', now())
        WHERE id=$1
       RETURNING id, sheet_number, current_rev, issue_status, issued_at, releases`, [id, status, userId])).rows[0]
  })
}
