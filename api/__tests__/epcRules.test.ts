import { describe, it, expect, vi } from 'vitest'
import {
  levelBids, milestoneBlocker, evaluateGuarantee, delayDamages, addMonths, validity, PO_MILESTONES,
  type MilestoneState, type DelayDamagesInput,
} from '../services/epc/rules'
import { Body, isFuture } from '../services/epc/common'

describe('levelBids', () => {
  const bid = (id: string, bidAmount: number | null, adjustments: number[] = [], compliant: boolean | null = true) =>
    ({ id, bidAmount, adjustments, compliant, technicalScore: null })

  it('re-orders bids once scope gaps are priced in', () => {
    const r = levelBids([bid('low', 100_000, [30_000]), bid('high', 120_000)])
    expect(r).toEqual([
      { id: 'low', leveledPrice: 130_000, priceRank: 2 },
      { id: 'high', leveledPrice: 120_000, priceRank: 1 },
    ])
  })
  it('never ranks a bid that failed or has not had its compliance check', () => {
    const r = levelBids([bid('failed', 1, [], false), bid('unchecked', 2, [], null), bid('ok', 3)])
    expect(r.map(x => x.priceRank)).toEqual([null, null, 1])
  })
  it('gives equal prices the same rank and leaves an unpriced bid unranked', () => {
    expect(levelBids([bid('a', 10), bid('b', 10), bid('c', 11), bid('d', null)]).map(x => x.priceRank)).toEqual([1, 1, 3, null])
  })
  it('does not accumulate floating point error', () => {
    expect(levelBids([bid('a', 0.1, [0.2])])[0]!.leveledPrice).toBe(0.3)
  })
})

describe('milestoneBlocker', () => {
  const upTo = (n: number, fat: string | null = null): MilestoneState[] =>
    PO_MILESTONES.map((kind, i) => ({ kind, actual_date: i < n ? '2026-01-01' : null, result: kind === 'fat' ? fat : null }))

  it('requires the previous step', () => {
    expect(milestoneBlocker('drawings_submitted', upTo(0))).toBeNull()
    expect(milestoneBlocker('fabrication_start', upTo(1))).toMatch(/drawings approved/)
  })
  it.each([[null, /result first/], ['fail', /failed/]])('blocks shipping on a FAT result of %s', (fat, msg) => {
    expect(milestoneBlocker('shipped', upTo(5, fat))).toMatch(msg)
  })
  it.each(['pass', 'waived'])('allows shipping when the FAT is %s', fat => {
    expect(milestoneBlocker('shipped', upTo(5, fat))).toBeNull()
  })
})

describe('evaluateGuarantee', () => {
  it('passes at exactly the tolerance limit and fails just beyond it', () => {
    const g = { guaranteed: 100, direction: 'min' as const, tolerancePct: 2 }
    expect(evaluateGuarantee({ ...g, measured: 98 }).status).toBe('pass')
    expect(evaluateGuarantee({ ...g, measured: 97.9 })).toMatchObject({ status: 'fail', limit: 98, shortfallPct: 2.1 })
  })
  it('treats a maximum the other way round', () => {
    const g = { guaranteed: 10, direction: 'max' as const, tolerancePct: 0 }
    expect(evaluateGuarantee({ ...g, measured: 9 }).status).toBe('pass')
    expect(evaluateGuarantee({ ...g, measured: 11 })).toMatchObject({ status: 'fail', shortfallPct: 10 })
  })
  it('is not tested until something is measured, including when the measurement is zero', () => {
    expect(evaluateGuarantee({ guaranteed: 5, direction: 'min', tolerancePct: 0, measured: null }).status).toBe('not_tested')
    expect(evaluateGuarantee({ guaranteed: 5, direction: 'min', tolerancePct: 0, measured: 0 }).status).toBe('fail')
  })
})

describe('delayDamages', () => {
  const base: DelayDamagesInput = {
    completionDate: '2026-06-01', graceDays: 0, ratePerDay: 1000, capAmount: null,
    extensionDays: 0, actualFinish: null, plannedFinish: null, today: '2026-05-01',
  }
  it('is zero before the completion date', () => {
    expect(delayDamages(base)).toMatchObject({ basis: 'today', daysLate: 0, exposure: 0 })
  })
  it('uses the actual finish once there is one', () => {
    expect(delayDamages({ ...base, actualFinish: '2026-06-11', today: '2026-09-01' })).toMatchObject({ basis: 'actual', daysLate: 10, exposure: 10_000 })
  })
  it('uses a later planned finish, but not one that has already passed', () => {
    expect(delayDamages({ ...base, plannedFinish: '2026-06-21' })).toMatchObject({ basis: 'planned', daysLate: 20 })
    expect(delayDamages({ ...base, plannedFinish: '2026-05-20', today: '2026-06-04' })).toMatchObject({ basis: 'today', daysLate: 3 })
  })
  it('takes off granted extension and grace days', () => {
    expect(delayDamages({ ...base, actualFinish: '2026-06-21', extensionDays: 5, graceDays: 5 }))
      .toMatchObject({ adjustedCompletionDate: '2026-06-06', daysLate: 15, chargeableDays: 10, exposure: 10_000 })
  })
  it('stops at the cap', () => {
    expect(delayDamages({ ...base, actualFinish: '2026-06-21', capAmount: 7500 })).toMatchObject({ exposure: 7500, capped: true })
    expect(delayDamages({ ...base, actualFinish: '2026-06-21', capAmount: 20_000 })).toMatchObject({ exposure: 20_000, capped: false })
  })
})

describe('dated documents', () => {
  it('clamps month arithmetic to the end of a short month', () => {
    expect(addMonths('2026-01-31', 1)).toBe('2026-02-28')
    expect(addMonths('2027-12-15', 24)).toBe('2029-12-15')
  })
  it('distinguishes upcoming, active, expiring and expired', () => {
    const v = (end: string | null, start = '2026-01-01') => validity(start, end, '2026-06-01')
    expect(v(null, '2026-07-01')).toBe('upcoming')
    expect(v(null)).toBe('active')
    expect(v('2026-07-02')).toBe('active')
    expect(v('2026-07-01')).toBe('expiring')
    expect(v('2026-06-01')).toBe('expiring')
    expect(v('2026-05-31')).toBe('expired')
  })
})

describe('reading a request body', () => {
  const body = (raw: unknown) => new Body(raw)

  it('says what is wrong in a full sentence, with the limit', () => {
    expect(() => body({ grace_days: 15000 }).integer('grace_days', 0, 365)).toThrow('Grace days must be 365 or less.')
    expect(() => body({ rate_per_day: -1 }).number('rate_per_day', 0)).toThrow('Rate per day must be 0 or more.')
    expect(() => body({}).requiredText('title')).toThrow('Title is required.')
  })

  it('accepts today from a user whose day started before the server\'s', () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-12-24T20:00:00Z')) // already the 25th in Manila
      expect(isFuture('2026-12-25')).toBe(false)
      expect(isFuture('2026-12-26')).toBe(true)
    } finally { vi.useRealTimers() }
  })
})
