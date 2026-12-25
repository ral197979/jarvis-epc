/**
 * Denver Engineering — Subcontract Service (v10.8.0)
 * ────────────────────────────────────────────────────
 * Bid Package → Bid Submission → Award → Subcontract → Invoice pipeline.
 *
 * All queries go through tenantQuery for RLS enforcement. Entering, evaluating and
 * awarding bids lives in bidEvaluationService.ts.
 */
import { tenantQuery, tenantTransaction } from '../../db/pool'
import { type Body, RuleError, notFound, usableVendor } from '../epc/common'

// ─── Types ────────────────────────────────────────────────────────────────────

export type BidPkgStatus  = 'draft' | 'issued' | 'closed' | 'awarded' | 'cancelled'
export type BidSubStatus  = 'pending' | 'accepted' | 'declined' | 'withdrawn'
export type ScStatus      = 'active' | 'suspended' | 'complete' | 'terminated'
export type ScInvStatus   = 'draft' | 'submitted' | 'approved' | 'rejected'

export interface BidPackage {
  id:              string
  projectId:       string
  changeOrderId:   string | null
  pkgNumber:       number
  title:           string
  scope:           string | null
  csiCode:         string | null
  status:          BidPkgStatus
  budgetAmount:    number | null
  bidDueDate:      string | null
  issuedAt:        string | null
  closedAt:        string | null
  awardedAt:       string | null
  createdBy:       string | null
  createdAt:       string
  submissionCount?: number
  packageType:     'subcontract' | 'equipment'
  requiredOnSite:  string | null
  longLead:        boolean
}

export interface BidSubmission {
  id:            string
  bidPackageId:  string
  vendorId:      string
  vendorName?:   string
  status:        BidSubStatus
  bidAmount:     number | null
  notes:         string | null
  submittedAt:   string
  reviewedAt:    string | null
  reviewedBy:    string | null
}

export interface Subcontract {
  id:               string
  projectId:        string
  bidPackageId:     string | null
  bidSubmissionId:  string | null
  vendorId:         string
  vendorName?:      string
  scNumber:         number
  title:            string
  scope:            string | null
  status:           ScStatus
  contractValue:    number
  retentionPct:     number
  startDate:        string | null
  endDate:          string | null
  executedAt:       string | null
  createdAt:        string
  invoicedTotal?:   number
  approvedTotal?:   number
}

export interface ScInvoice {
  id:             string
  subcontractId:  string
  invNumber:      number
  periodStart:    string
  periodEnd:      string
  grossAmount:    number
  retentionHeld:  number
  netAmount:      number
  status:         ScInvStatus
  submittedAt:    string | null
  reviewedBy:     string | null
  reviewedAt:     string | null
  reviewNotes:    string | null
  createdAt:      string
}

// ─── Bid packages ─────────────────────────────────────────────────────────────

/** Request field, column, and how it is read. Creating a package uses them all, in this order; an edit uses those it sends. */
const PACKAGE_DETAILS: readonly [string, string, (b: Body) => unknown][] = [
  ['title',          'title',            b => b.requiredText('title', 500)],
  ['scope',          'scope',            b => b.text('scope', 20_000)],
  ['csiCode',        'csi_code',         b => b.text('csiCode', 20)],
  ['budgetAmount',   'budget_amount',    b => b.number('budgetAmount', 0)],
  ['bidDueDate',     'bid_due_date',     b => b.date('bidDueDate')],
  ['requiredOnSite', 'required_on_site', b => b.date('requiredOnSite')],
  ['longLead',       'long_lead',        b => b.boolean('longLead') ?? false],
]

export async function createBidPackage(tenantId: string, projectId: string, createdBy: string | null, b: Body): Promise<BidPackage> {
  const changeOrderId = b.uuid('changeOrderId'), details = PACKAGE_DETAILS.map(([, , read]) => read(b))
  // Foreign-key checks bypass row-level security, so another tenant's id would otherwise be accepted.
  if (changeOrderId && !(await tenantQuery(tenantId, 'SELECT 1 FROM change_orders WHERE id=$1 AND tenant_id=$2 AND project_id=$3', [changeOrderId, tenantId, projectId])).rows[0]) {
    throw notFound('Change order')
  }
  const res = await tenantQuery(tenantId,
    `INSERT INTO bid_packages
       (tenant_id, project_id, change_order_id, pkg_number, title, scope,
        csi_code, budget_amount, bid_due_date, required_on_site, long_lead, package_type, created_by)
     VALUES (
       $1, $2, $3,
       COALESCE((SELECT MAX(pkg_number) FROM bid_packages WHERE tenant_id=$1 AND project_id=$2), 0) + 1,
       $4, $5, $6, $7, $8, $9, $10, $11, $12
     ) RETURNING *`,
    [tenantId, projectId, changeOrderId, ...details, b.oneOf('packageType', ['subcontract', 'equipment'] as const) ?? 'subcontract', createdBy],
  )
  return _mapPkg(res.rows[0])
}

/** Corrections, and more time to bid. Once bidding has closed the bids answer this package as it stands. */
export async function updateBidPackage(tenantId: string, id: string, b: Body): Promise<BidPackage> {
  const sent = PACKAGE_DETAILS.filter(([key]) => b.has(key))
  if (!sent.length) throw new RuleError('Nothing to change.', 422)
  const res = await tenantQuery(tenantId,
    `UPDATE bid_packages SET ${sent.map(([, column], i) => `${column}=$${i + 3}`).join(', ')}, updated_at=now()
      WHERE id=$1 AND tenant_id=$2 AND status IN ('draft','issued') RETURNING *`, [id, tenantId, ...sent.map(([, , read]) => read(b))])
  if (!res.rows[0]) throw new RuleError('Bidding has closed, so this package can no longer change.')
  return _mapPkg(res.rows[0])
}

export async function listBidPackages(
  tenantId: string,
  projectId: string,
  status?: BidPkgStatus,
): Promise<BidPackage[]> {
  const res = await tenantQuery(tenantId,
    `SELECT bp.*,
            (SELECT COUNT(*) FROM bid_submissions bs WHERE bs.bid_package_id=bp.id) AS submission_count
     FROM bid_packages bp
     WHERE bp.tenant_id=$1 AND bp.project_id=$2
       AND ($3::bid_pkg_status IS NULL OR bp.status=$3)
     ORDER BY bp.created_at DESC`,
    [tenantId, projectId, status ?? null],
  )
  return res.rows.map(_mapPkg)
}

export async function getBidPackage(tenantId: string, id: string): Promise<BidPackage | null> {
  const res = await tenantQuery(tenantId,
    `SELECT bp.*,
            (SELECT COUNT(*) FROM bid_submissions bs WHERE bs.bid_package_id=bp.id) AS submission_count
     FROM bid_packages bp WHERE bp.id=$1 AND bp.tenant_id=$2`,
    [id, tenantId],
  )
  return res.rows[0] ? _mapPkg(res.rows[0]) : null
}

// ─── Bid package workflow ─────────────────────────────────────────────────────

export async function issueBidPackage(tenantId: string, id: string): Promise<BidPackage | null> {
  const res = await tenantQuery(tenantId,
    `UPDATE bid_packages SET status='issued', issued_at=now(), updated_at=now()
     WHERE id=$1 AND tenant_id=$2 AND status='draft' RETURNING *`,
    [id, tenantId],
  )
  return res.rows[0] ? _mapPkg(res.rows[0]) : null
}

export async function closeBidPackage(tenantId: string, id: string): Promise<BidPackage | null> {
  const res = await tenantQuery(tenantId,
    `UPDATE bid_packages SET status='closed', closed_at=now(), updated_at=now()
     WHERE id=$1 AND tenant_id=$2 AND status='issued' RETURNING *`,
    [id, tenantId],
  )
  return res.rows[0] ? _mapPkg(res.rows[0]) : null
}

export async function cancelBidPackage(tenantId: string, id: string): Promise<BidPackage | null> {
  const res = await tenantQuery(tenantId,
    `UPDATE bid_packages SET status='cancelled', updated_at=now()
     WHERE id=$1 AND tenant_id=$2 AND status IN ('draft','issued','closed') RETURNING *`,
    [id, tenantId],
  )
  return res.rows[0] ? _mapPkg(res.rows[0]) : null
}

// ─── Bid submissions ──────────────────────────────────────────────────────────

export async function listBidSubmissions(
  tenantId: string,
  bidPackageId: string,
): Promise<BidSubmission[]> {
  const res = await tenantQuery(tenantId,
    `SELECT bs.*, v.name AS vendor_name
     FROM bid_submissions bs
     LEFT JOIN vendors v ON v.id=bs.vendor_id
     WHERE bs.tenant_id=$1 AND bs.bid_package_id=$2
     ORDER BY bs.bid_amount ASC NULLS LAST`,
    [tenantId, bidPackageId],
  )
  return res.rows.map(_mapSub)
}

// ─── Subcontracts ─────────────────────────────────────────────────────────────

export async function createSubcontract(
  tenantId: string,
  input: {
    projectId:     string
    vendorId:      string
    title:         string
    scope?:        string
    contractValue: number
    retentionPct?: number
    startDate?:    string
    endDate?:      string
    createdBy?:    string
  },
): Promise<Subcontract> {
  // The vendor is looked up under RLS: a foreign-key check alone would accept another tenant's id.
  const res = await tenantTransaction(tenantId, async client => {
    await usableVendor(client, input.vendorId)
    return client.query(
    `INSERT INTO subcontracts
       (tenant_id, project_id, vendor_id, sc_number, title, scope,
        contract_value, retention_pct, start_date, end_date, created_by)
     VALUES (
       $1, $2, $3,
       COALESCE((SELECT MAX(sc_number) FROM subcontracts WHERE tenant_id=$1 AND project_id=$2), 0) + 1,
       $4, $5, $6, $7, $8, $9, $10
     ) RETURNING *`,
    [tenantId, input.projectId, input.vendorId,
     input.title, input.scope ?? null,
     input.contractValue, input.retentionPct ?? 10,
     input.startDate ?? null, input.endDate ?? null,
     input.createdBy ?? null],
    )
  })
  return _mapSc(res.rows[0])
}

export async function listSubcontracts(
  tenantId: string,
  projectId: string,
  status?: ScStatus,
): Promise<Subcontract[]> {
  const res = await tenantQuery(tenantId,
    `SELECT sc.*, v.name AS vendor_name,
            COALESCE(SUM(si.gross_amount), 0) AS invoiced_total,
            COALESCE(SUM(si.gross_amount) FILTER (WHERE si.status='approved'), 0) AS approved_total
     FROM subcontracts sc
     LEFT JOIN vendors v ON v.id=sc.vendor_id
     LEFT JOIN subcontract_invoices si ON si.subcontract_id=sc.id
     WHERE sc.tenant_id=$1 AND sc.project_id=$2
       AND ($3::subcontract_status IS NULL OR sc.status=$3)
     GROUP BY sc.id, v.name
     ORDER BY sc.created_at DESC`,
    [tenantId, projectId, status ?? null],
  )
  return res.rows.map(_mapSc)
}

export async function getSubcontract(tenantId: string, id: string): Promise<Subcontract | null> {
  const res = await tenantQuery(tenantId,
    `SELECT sc.*, v.name AS vendor_name,
            COALESCE(SUM(si.gross_amount), 0) AS invoiced_total,
            COALESCE(SUM(si.gross_amount) FILTER (WHERE si.status='approved'), 0) AS approved_total
     FROM subcontracts sc
     LEFT JOIN vendors v ON v.id=sc.vendor_id
     LEFT JOIN subcontract_invoices si ON si.subcontract_id=sc.id
     WHERE sc.id=$1 AND sc.tenant_id=$2
     GROUP BY sc.id, v.name`,
    [id, tenantId],
  )
  return res.rows[0] ? _mapSc(res.rows[0]) : null
}

/** Termination is final: the package may since have been awarded to someone else. */
export async function updateSubcontractStatus(
  tenantId: string,
  id: string,
  status: ScStatus,
): Promise<Subcontract | null> {
  const res = await tenantQuery(tenantId,
    `UPDATE subcontracts SET status=$3, updated_at=now()
     WHERE id=$1 AND tenant_id=$2 AND status <> 'terminated' RETURNING *`,
    [id, tenantId, status],
  )
  return res.rows[0] ? _mapSc(res.rows[0]) : null
}

// ─── Invoices ─────────────────────────────────────────────────────────────────

export async function createInvoice(
  tenantId: string,
  input: {
    subcontractId: string
    periodStart:   string
    periodEnd:     string
    grossAmount:   number
    retentionPct?: number
  },
): Promise<ScInvoice> {
  // Fetch subcontract retention if not provided
  const scRes = await tenantQuery(tenantId,
    `SELECT retention_pct FROM subcontracts WHERE id=$1 AND tenant_id=$2`,
    [input.subcontractId, tenantId],
  )
  const retPct = input.retentionPct ?? (scRes.rows[0] ? Number(scRes.rows[0]['retention_pct']) : 10)
  const retentionHeld = Math.round(input.grossAmount * retPct) / 100
  const netAmount = input.grossAmount - retentionHeld

  const res = await tenantQuery(tenantId,
    `INSERT INTO subcontract_invoices
       (tenant_id, subcontract_id, inv_number, period_start, period_end,
        gross_amount, retention_held, net_amount)
     VALUES (
       $1, $2,
       COALESCE((SELECT MAX(inv_number) FROM subcontract_invoices WHERE subcontract_id=$2), 0) + 1,
       $3, $4, $5, $6, $7
     ) RETURNING *`,
    [tenantId, input.subcontractId, input.periodStart, input.periodEnd,
     input.grossAmount, retentionHeld, netAmount],
  )
  return _mapInv(res.rows[0])
}

export async function listInvoices(
  tenantId: string,
  subcontractId: string,
): Promise<ScInvoice[]> {
  const res = await tenantQuery(tenantId,
    `SELECT * FROM subcontract_invoices
     WHERE tenant_id=$1 AND subcontract_id=$2
     ORDER BY inv_number DESC`,
    [tenantId, subcontractId],
  )
  return res.rows.map(_mapInv)
}

export async function submitInvoice(tenantId: string, id: string): Promise<ScInvoice | null> {
  const res = await tenantQuery(tenantId,
    `UPDATE subcontract_invoices
     SET status='submitted', submitted_at=now(), updated_at=now()
     WHERE id=$1 AND tenant_id=$2 AND status='draft' RETURNING *`,
    [id, tenantId],
  )
  return res.rows[0] ? _mapInv(res.rows[0]) : null
}

export async function reviewInvoice(
  tenantId: string,
  id: string,
  approve: boolean,
  userId: string,
  reviewNotes?: string,
): Promise<ScInvoice | null> {
  const res = await tenantQuery(tenantId,
    `UPDATE subcontract_invoices
     SET status=$3, reviewed_by=$4, reviewed_at=now(), review_notes=$5, updated_at=now()
     WHERE id=$1 AND tenant_id=$2 AND status='submitted' RETURNING *`,
    [id, tenantId, approve ? 'approved' : 'rejected', userId, reviewNotes ?? null],
  )
  return res.rows[0] ? _mapInv(res.rows[0]) : null
}

// ─── Project summary ──────────────────────────────────────────────────────────

export interface SubcontractSummary {
  totalSubcontracts:    number
  totalContractValue:   number
  totalInvoiced:        number
  totalApproved:        number
  activeBidPackages:    number
}

export async function getSubcontractSummary(
  tenantId: string,
  projectId: string,
): Promise<SubcontractSummary> {
  const [scRes, pkgRes] = await Promise.all([
    tenantQuery(tenantId,
      `SELECT
         COUNT(*)                                   AS total_subcontracts,
         COALESCE(SUM(contract_value), 0)           AS total_contract_value,
         COALESCE((
           SELECT SUM(gross_amount)
           FROM subcontract_invoices si
           JOIN subcontracts s2 ON s2.id=si.subcontract_id
           WHERE s2.project_id=$2 AND s2.tenant_id=$1
         ), 0)                                      AS total_invoiced,
         COALESCE((
           SELECT SUM(gross_amount)
           FROM subcontract_invoices si
           JOIN subcontracts s2 ON s2.id=si.subcontract_id
           WHERE s2.project_id=$2 AND s2.tenant_id=$1 AND si.status='approved'
         ), 0)                                      AS total_approved
       FROM subcontracts
       WHERE tenant_id=$1 AND project_id=$2 AND status='active'`,
      [tenantId, projectId],
    ),
    tenantQuery(tenantId,
      `SELECT COUNT(*) AS active_bid_packages
       FROM bid_packages
       WHERE tenant_id=$1 AND project_id=$2 AND status IN ('issued','closed')`,
      [tenantId, projectId],
    ),
  ])
  const r = scRes.rows[0]
  return {
    totalSubcontracts:  Number(r['total_subcontracts']),
    totalContractValue: Number(r['total_contract_value']),
    totalInvoiced:      Number(r['total_invoiced']),
    totalApproved:      Number(r['total_approved']),
    activeBidPackages:  Number(pkgRes.rows[0]['active_bid_packages']),
  }
}

// ─── Mappers ──────────────────────────────────────────────────────────────────

/** The driver returns DATE as a local-midnight Date, so the parts are read locally: "Mon Jun 01" was the bug here. */
function isoDay(v: unknown): string | null {
  if (v == null) return null
  if (!(v instanceof Date)) return String(v).slice(0, 10)
  return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`
}

function _mapPkg(r: Record<string, unknown>): BidPackage {
  return {
    id:            r['id'] as string,
    projectId:     r['project_id'] as string,
    changeOrderId: (r['change_order_id'] as string) ?? null,
    pkgNumber:     Number(r['pkg_number']),
    title:         r['title'] as string,
    scope:         (r['scope'] as string) ?? null,
    csiCode:       (r['csi_code'] as string) ?? null,
    status:        r['status'] as BidPkgStatus,
    budgetAmount:  r['budget_amount'] != null ? Number(r['budget_amount']) : null,
    bidDueDate:    isoDay(r['bid_due_date']),
    issuedAt:      r['issued_at']  ? new Date(r['issued_at'] as string).toISOString() : null,
    closedAt:      r['closed_at']  ? new Date(r['closed_at'] as string).toISOString() : null,
    awardedAt:     r['awarded_at'] ? new Date(r['awarded_at'] as string).toISOString() : null,
    createdBy:     (r['created_by'] as string) ?? null,
    createdAt:     new Date(r['created_at'] as string).toISOString(),
    submissionCount: r['submission_count'] != null ? Number(r['submission_count']) : undefined,
    packageType:    r['package_type'] === 'equipment' ? 'equipment' : 'subcontract',
    requiredOnSite: isoDay(r['required_on_site']),
    longLead:       r['long_lead'] === true,
  }
}

function _mapSub(r: Record<string, unknown>): BidSubmission {
  return {
    id:           r['id'] as string,
    bidPackageId: r['bid_package_id'] as string,
    vendorId:     r['vendor_id'] as string,
    vendorName:   (r['vendor_name'] as string) ?? undefined,
    status:       r['status'] as BidSubStatus,
    bidAmount:    r['bid_amount'] != null ? Number(r['bid_amount']) : null,
    notes:        (r['notes'] as string) ?? null,
    submittedAt:  new Date(r['submitted_at'] as string).toISOString(),
    reviewedAt:   r['reviewed_at'] ? new Date(r['reviewed_at'] as string).toISOString() : null,
    reviewedBy:   (r['reviewed_by'] as string) ?? null,
  }
}

function _mapSc(r: Record<string, unknown>): Subcontract {
  return {
    id:              r['id'] as string,
    projectId:       r['project_id'] as string,
    bidPackageId:    (r['bid_package_id'] as string) ?? null,
    bidSubmissionId: (r['bid_submission_id'] as string) ?? null,
    vendorId:        r['vendor_id'] as string,
    vendorName:      (r['vendor_name'] as string) ?? undefined,
    scNumber:        Number(r['sc_number']),
    title:           r['title'] as string,
    scope:           (r['scope'] as string) ?? null,
    status:          r['status'] as ScStatus,
    contractValue:   Number(r['contract_value']),
    retentionPct:    Number(r['retention_pct']),
    startDate:       isoDay(r['start_date']),
    endDate:         isoDay(r['end_date']),
    executedAt:      r['executed_at'] ? new Date(r['executed_at'] as string).toISOString() : null,
    createdAt:       new Date(r['created_at'] as string).toISOString(),
    invoicedTotal:   r['invoiced_total'] != null ? Number(r['invoiced_total']) : undefined,
    approvedTotal:   r['approved_total'] != null ? Number(r['approved_total']) : undefined,
  }
}

function _mapInv(r: Record<string, unknown>): ScInvoice {
  return {
    id:            r['id'] as string,
    subcontractId: r['subcontract_id'] as string,
    invNumber:     Number(r['inv_number']),
    periodStart:   isoDay(r['period_start']) ?? '',
    periodEnd:     isoDay(r['period_end']) ?? '',
    grossAmount:   Number(r['gross_amount']),
    retentionHeld: Number(r['retention_held']),
    netAmount:     Number(r['net_amount']),
    status:        r['status'] as ScInvStatus,
    submittedAt:   r['submitted_at'] ? new Date(r['submitted_at'] as string).toISOString() : null,
    reviewedBy:    (r['reviewed_by'] as string) ?? null,
    reviewedAt:    r['reviewed_at'] ? new Date(r['reviewed_at'] as string).toISOString() : null,
    reviewNotes:   (r['review_notes'] as string) ?? null,
    createdAt:     new Date(r['created_at'] as string).toISOString(),
  }
}
