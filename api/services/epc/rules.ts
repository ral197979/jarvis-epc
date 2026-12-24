/**
 * Denver Engineering — EPC lifecycle rules.
 *
 * Pure functions only: no database, no clock except the `today` a caller passes.
 * Dates are ISO `YYYY-MM-DD` strings.
 */

const DAY_MS = 86_400_000
const utc = (d: string): number => Date.parse(`${d.slice(0, 10)}T00:00:00Z`)
export const daysBetween = (from: string, to: string): number => Math.round((utc(to) - utc(from)) / DAY_MS)
const cents = (n: number): number => Math.round(n * 100) / 100

// ─── Bid leveling ─────────────────────────────────────────────────────────────

export interface LevelingInput {
  id: string; bidAmount: number | null; adjustments: readonly number[]
  compliant: boolean | null; technicalScore: number | null
}
export interface LeveledBid { id: string; leveledPrice: number | null; priceRank: number | null }

/**
 * Leveled price = quoted price plus every adjustment. Only compliant bids are
 * ranked: a bid that failed a mandatory requirement, or that nobody has checked,
 * must not show up as "cheapest". Equal prices share a rank.
 */
export function levelBids(bids: readonly LevelingInput[]): LeveledBid[] {
  const priced = bids.map(b => ({
    id: b.id,
    leveledPrice: b.bidAmount == null ? null : cents(b.adjustments.reduce((s, a) => s + a, b.bidAmount)),
    ranked: b.compliant === true && b.bidAmount != null,
  }))
  const order = priced.filter(b => b.ranked).map(b => b.leveledPrice!).sort((a, b) => a - b)
  return priced.map(b => ({ id: b.id, leveledPrice: b.leveledPrice, priceRank: b.ranked ? order.indexOf(b.leveledPrice!) + 1 : null }))
}

// ─── Purchase order expediting ────────────────────────────────────────────────

export const PO_MILESTONES = [
  'drawings_submitted', 'drawings_approved', 'fabrication_start', 'fat', 'ready_to_ship', 'shipped', 'delivered',
] as const
export type PoMilestoneKind = typeof PO_MILESTONES[number]
export interface MilestoneState { kind: PoMilestoneKind; actual_date: string | null; result: string | null }

/**
 * Why a milestone cannot be recorded as reached yet, or null when it can.
 * Milestones happen in order, and nothing ships on a failed factory test.
 */
export function milestoneBlocker(kind: PoMilestoneKind, all: readonly MilestoneState[]): string | null {
  for (const prior of PO_MILESTONES.slice(0, PO_MILESTONES.indexOf(kind))) {
    const m = all.find(x => x.kind === prior)
    if (!m) continue                                   // not tracked on this order
    if (prior === 'fat') {
      if (m.result === 'fail') return 'The factory acceptance test failed. Record a passing retest, or a waiver with its reason, first.'
      if (m.result == null)    return 'Record the factory acceptance test result first.'
    } else if (!m.actual_date) {
      return `Record "${prior.replace(/_/g, ' ')}" first.`
    }
  }
  return null
}

// ─── Performance guarantees ───────────────────────────────────────────────────

export interface GuaranteeInput {
  guaranteed: number; direction: 'min' | 'max'; tolerancePct: number; measured: number | null
}
export interface GuaranteeResult { status: 'not_tested' | 'pass' | 'fail'; limit: number; shortfallPct: number | null }

/** The limit is the guaranteed value relaxed by the tolerance; meeting it exactly is a pass. */
export function evaluateGuarantee(g: GuaranteeInput): GuaranteeResult {
  const allowance = Math.abs(g.guaranteed) * g.tolerancePct / 100
  const limit = Number((g.direction === 'min' ? g.guaranteed - allowance : g.guaranteed + allowance).toFixed(4))
  if (g.measured == null) return { status: 'not_tested', limit, shortfallPct: null }
  const pass = g.direction === 'min' ? g.measured >= limit : g.measured <= limit
  const miss = g.direction === 'min' ? g.guaranteed - g.measured : g.measured - g.guaranteed
  return {
    status: pass ? 'pass' : 'fail', limit,
    shortfallPct: pass || g.guaranteed === 0 ? null : Number((miss / Math.abs(g.guaranteed) * 100).toFixed(2)),
  }
}

// ─── Delay damages ────────────────────────────────────────────────────────────

export interface DelayDamagesInput {
  completionDate: string; graceDays: number; ratePerDay: number; capAmount: number | null
  /** Extension of time already granted: approved change orders and settled claims. */
  extensionDays: number
  /** Recorded completion, if the project has finished. */
  actualFinish: string | null
  /** Current planned finish, if one is recorded. */
  plannedFinish: string | null
  today: string
}
export interface DelayDamages {
  adjustedCompletionDate: string
  basis: 'actual' | 'planned' | 'today'; basisDate: string
  daysLate: number; chargeableDays: number; exposure: number; capped: boolean
}

/**
 * Exposure to the owner for finishing late.
 *
 * An unfinished job is measured against its planned finish, but never earlier
 * than today: a plan that has already slipped past cannot show zero exposure.
 * Grace is a threshold, not a discount on every day — once it is exceeded, only
 * the days beyond it are charged.
 */
export function delayDamages(i: DelayDamagesInput): DelayDamages {
  const adjusted = new Date(utc(i.completionDate) + i.extensionDays * DAY_MS).toISOString().slice(0, 10)
  let basis: DelayDamages['basis'] = 'today'
  let basisDate = i.today
  if (i.actualFinish) { basis = 'actual'; basisDate = i.actualFinish }
  else if (i.plannedFinish && utc(i.plannedFinish) >= utc(i.today)) { basis = 'planned'; basisDate = i.plannedFinish }
  const daysLate = Math.max(0, daysBetween(adjusted, basisDate))
  const chargeableDays = Math.max(0, daysLate - i.graceDays)
  const raw = cents(chargeableDays * i.ratePerDay)
  const capped = i.capAmount != null && raw > i.capAmount
  return { adjustedCompletionDate: adjusted, basis, basisDate: basisDate.slice(0, 10), daysLate, chargeableDays, exposure: capped ? i.capAmount! : raw, capped }
}

// ─── Dated documents: bonds, insurance, warranties, permits ───────────────────

/** Last day of cover for a term of whole months, clamped to month end (31 Jan + 1 month = 28/29 Feb). */
export function addMonths(start: string, months: number): string {
  const [y, m, d] = start.slice(0, 10).split('-').map(Number) as [number, number, number]
  const last = new Date(Date.UTC(y, m - 1 + months + 1, 0)).getUTCDate()
  return new Date(Date.UTC(y, m - 1 + months, Math.min(d, last))).toISOString().slice(0, 10)
}

export type Validity = 'upcoming' | 'active' | 'expiring' | 'expired'

/** `expiring` = inside the warning window, so a renewal can be chased before cover lapses. */
export function validity(start: string, end: string | null, today: string, warnDays = 30): Validity {
  if (utc(start) > utc(today)) return 'upcoming'
  if (end == null) return 'active'
  const left = daysBetween(today, end)
  return left < 0 ? 'expired' : left <= warnDays ? 'expiring' : 'active'
}

// ─── Commitments ─────────────────────────────────────────────────────────────

/** An order commits money from approval onward, and never once cancelled. */
export const COMMITTED_PO_STATUSES = ['approved', 'issued', 'partial_delivery', 'delivered', 'invoiced', 'closed'] as const
export const isCommittedPo = (status: string | null | undefined): boolean =>
  (COMMITTED_PO_STATUSES as readonly string[]).includes((status ?? '').toLowerCase())
