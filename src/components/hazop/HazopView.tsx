/**
 * HAZOP studies: each study holds deviations with their safeguards, risk rank and
 * recommendation. An open recommendation holds the Issued for Construction gate.
 *
 * API: /projects/:id/hazop-studies · /hazop-studies/:id/items · /hazop-items/:id(/close)
 */
import React, { useState } from 'react'
import { Noted, ProjectPage, Register, Status, card, day, opts, type Field } from '../registers/ui'

interface Study { id: string; title: string; study_date: string | null; facilitator: string | null; participants: string | null; item_count: number; open_recommendations: number }
interface Item {
  id: string; node: string; parameter: string; deviation: string; cause: string; consequence: string
  safeguards: string | null; severity: number; likelihood: number; recommendation: string | null
  action_owner: string | null; due_date: string | null; status: 'open' | 'closed' | 'no_action'; resolution: string | null
}

const STUDY_FIELDS: Field[] = [
  { key: 'title', label: 'Study title', required: true },
  { key: 'study_date', label: 'Study date', type: 'date' },
  { key: 'facilitator', label: 'Facilitator' },
  { key: 'participants', label: 'Participants', type: 'textarea' },
]
const RATING = ['1', '2', '3', '4', '5'].map(v => ({ value: v, label: v }))
const ITEM_FIELDS: Field[] = [
  { key: 'node', label: 'Node', required: true },
  { key: 'parameter', label: 'Parameter', type: 'select', required: true, options: opts(['flow', 'pressure', 'temperature', 'level', 'composition', 'reaction', 'maintenance', 'other']) },
  { key: 'deviation', label: 'Deviation', type: 'select', required: true, options: opts(['no', 'more', 'less', 'reverse', 'as_well_as', 'part_of', 'other_than']) },
  { key: 'severity', label: 'Severity (1–5)', type: 'select', required: true, options: RATING },
  { key: 'likelihood', label: 'Likelihood (1–5)', type: 'select', required: true, options: RATING },
  { key: 'action_owner', label: 'Action owner' },
  { key: 'due_date', label: 'Due', type: 'date' },
  { key: 'cause', label: 'Cause', type: 'textarea', required: true },
  { key: 'consequence', label: 'Consequence', type: 'textarea', required: true },
  { key: 'safeguards', label: 'Existing safeguards', type: 'textarea' },
  { key: 'recommendation', label: 'Recommendation (leave blank if the safeguards are enough)', type: 'textarea' },
]

function Risk({ severity, likelihood }: { severity: number; likelihood: number }) {
  const score = severity * likelihood
  const color = score >= 15 ? 'var(--jarvis-red)' : score >= 8 ? 'var(--jarvis-amb)' : 'var(--jarvis-grn)'
  return <strong style={{ color }}>{score} ({score >= 15 ? 'high' : score >= 8 ? 'medium' : 'low'})</strong>
}

function Studies({ projectId }: { projectId: string }) {
  const [study, setStudy] = useState<Study | null>(null)
  const [version, setVersion] = useState(0)
  return (
    <>
      <Register<Study>
        key={version} path={`/projects/${projectId}/hazop-studies`} title="Studies" noun="study" fields={STUDY_FIELDS}
        empty="No HAZOP studies yet. Add one, then record each deviation the team reviews."
        onRow={setStudy} selectedId={study?.id}
        columns={[
          { header: 'Study', cell: s => s.title },
          { header: 'Date', cell: s => day(s.study_date) },
          { header: 'Facilitator', cell: s => <Noted value={s.facilitator ?? '—'} notes={[s.participants && `With ${s.participants}`]} /> },
          { header: 'Deviations', cell: s => s.item_count },
          { header: 'Open recommendations', cell: s => s.open_recommendations },
        ]} />
      {study ? (
        <Register<Item>
          key={study.id} path={`/hazop-studies/${study.id}/items`} title={`Deviations: ${study.title}`} noun="deviation" fields={ITEM_FIELDS}
          empty="No deviations recorded for this study."
          onChanged={() => setVersion(v => v + 1)}
          columns={[
            { header: 'Node', cell: i => i.node },
            { header: 'Deviation', cell: i => `${i.deviation.replace(/_/g, ' ')} ${i.parameter}` },
            { header: 'Cause → consequence', cell: i => <Noted value={<>{i.cause} → {i.consequence}</>} notes={[i.safeguards && `Safeguards: ${i.safeguards}`]} /> },
            { header: 'Risk', cell: i => <Risk severity={i.severity} likelihood={i.likelihood} /> },
            { header: 'Recommendation', cell: i => i.recommendation ?? 'None: safeguards accepted' },
            { header: 'Owner / due', cell: i => `${i.action_owner ?? '—'} / ${day(i.due_date)}` },
            { header: 'Status', cell: i => <><Status value={i.status} />{i.resolution && <div style={{ fontSize: 11, color: 'var(--jarvis-ts)' }}>{i.resolution}</div>}</> },
          ]}
          actions={[{
            label: 'Reassign', show: i => i.status === 'open', method: 'PATCH', path: i => `/hazop-items/${i.id}`,
            fields: i => [{ key: 'action_owner', label: 'Action owner', required: true, initial: i.action_owner ?? '' }, { key: 'due_date', label: 'Due', type: 'date', required: true, initial: i.due_date ?? '' }],
          }, {
            label: 'Close', show: i => i.status === 'open', path: i => `/hazop-items/${i.id}/close`,
            fields: () => [{ key: 'resolution', label: 'How it was resolved', type: 'textarea', required: true }],
          }]} />
      ) : <div style={{ ...card, fontSize: 13, color: 'var(--jarvis-ts)' }}>Select a study to see its deviations.</div>}
    </>
  )
}

export default function HazopView() {
  return (
    <ProjectPage title="HAZOP" subtitle="Hazard and operability studies. Open recommendations hold the Issued for Construction gate." tabs={[{ id: 'studies', label: 'Studies' }]}>
      {projectId => <Studies key={projectId} projectId={projectId} />}
    </ProjectPage>
  )
}
