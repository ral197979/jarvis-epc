/**
 * StatusBadge — inline status indicator with dot
 * Extracted from JarvisCore `Ae()` (Phase 7)
 *
 * Renders a small coloured dot + status text for any EPC record status.
 */
import React from 'react'

export type StatusValue =
  | 'active' | 'won' | 'paid' | 'complete' | 'approved'
  | 'answered' | 'resolved' | 'received' | 'closed'
  | 'new' | 'draft' | 'pending' | 'submitted' | 'upcoming' | 'issued'
  | 'open' | 'qualified' | 'in-progress' | 'sent' | 'shipped'
  | 'proposal' | 'negotiation' | 'overdue' | 'lost' | 'rejected'
  | 'revise-resubmit' | string

const STATUS_COLORS: Record<string, string> = {
  active:            'var(--jarvis-grn)',
  won:               'var(--jarvis-grn)',
  paid:              'var(--jarvis-grn)',
  complete:          'var(--jarvis-grn)',
  approved:          'var(--jarvis-grn)',
  answered:          'var(--jarvis-grn)',
  resolved:          'var(--jarvis-grn)',
  received:          'var(--jarvis-grn)',
  closed:            'var(--jarvis-ts)',
  pass:              'var(--jarvis-grn)',
  delivered:         'var(--jarvis-grn)',
  awarded:           'var(--jarvis-grn)',
  accepted:          'var(--jarvis-grn)',
  new:               'var(--jarvis-blue)',
  draft:             'var(--jarvis-blue)',
  pending:           'var(--jarvis-blue)',
  submitted:         'var(--jarvis-blue)',
  upcoming:          'var(--jarvis-blue)',
  issued:            'var(--jarvis-blue)',
  open:              'var(--jarvis-amb)',
  qualified:         'var(--jarvis-amb)',
  'in-progress':     'var(--jarvis-amb)',
  sent:              'var(--jarvis-amb)',
  shipped:           'var(--jarvis-amb)',
  proposal:          'var(--jarvis-pur)',
  negotiation:       'var(--jarvis-pur)',
  overdue:           'var(--jarvis-red)',
  late:              'var(--jarvis-red)',
  expired:           'var(--jarvis-red)',
  fail:              'var(--jarvis-red)',
  failed:            'var(--jarvis-red)',
  lost:              'var(--jarvis-red)',
  rejected:          'var(--jarvis-red)',
  'revise-resubmit': 'var(--jarvis-amb)',
}

export interface StatusBadgeProps {
  status: StatusValue
}

export function StatusBadge({ status }: StatusBadgeProps) {
  const color = STATUS_COLORS[status] ?? 'var(--jarvis-ts)'
  return (
    <span
      style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, color }}
    >
      <span
        aria-hidden
        style={{ width: 6, height: 6, borderRadius: 3, background: color, flexShrink: 0 }}
      />
      {status}
    </span>
  )
}
