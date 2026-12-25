/**
 * Work control: job hazard analyses, permits to work and toolbox talks.
 *
 * API: /projects/:id/safety/{jhas,permits,toolbox-talks} · /safety/jhas/:id/{steps,approve}
 *      /safety/permits/:id/{issue,reject,close}
 */
import React, { useEffect, useState } from 'react'
import { api, errorText } from '../registers/api'
import { Empty, FieldForm, Notice, Register, Status, Table, btn, card, day, label, opts } from '../registers/ui'

interface Step { id: string; step: string; hazard: string; control: string }
interface Jha { id: string; task: string; location: string | null; work_date: string | null; supervisor: string | null; steps: Step[]; status: string; approved_by_name: string | null }
interface Permit {
  id: string; permit_no: number; permit_type: string; description: string; location: string; holder: string; precautions: string | null
  valid_from: string; valid_to: string; jha_task: string | null; status: string; decided_by_name: string | null
}
interface Talk { id: string; topic: string; held_on: string; presenter: string; attendee_count: number; attendees: string | null; notes: string | null }

const when = (iso: string) => new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })

function JhaSteps({ jha, onChanged }: { jha: Jha; onChanged: () => void }) {
  const [adding, setAdding] = useState(false)
  const [error, setError] = useState('')
  const [removing, setRemoving] = useState(false)
  const remove = async (s: Step) => {
    setRemoving(true)
    try { await api(`/safety/jhas/${jha.id}/steps/${s.id}`, { method: 'DELETE' }); setError(''); onChanged() } catch (e) { setError(errorText(e)) } finally { setRemoving(false) }
  }
  const draft = jha.status === 'draft'
  return (
    <section style={card} aria-label={`Steps for ${jha.task}`}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
        <h2 style={{ fontSize: 15, fontWeight: 700, color: 'var(--jarvis-tx)', margin: 0 }}>{jha.task}: steps, hazards and controls</h2>
        {draft && !adding && <button type="button" style={btn('primary')} onClick={() => setAdding(true)}>Add step</button>}
      </div>
      {!draft && <Notice kind="info">Approved{jha.approved_by_name ? ` by ${jha.approved_by_name}` : ''}, so it can no longer change. Create a new JHA if the work changes.</Notice>}
      {error && <Notice kind="error">{error}</Notice>}
      {adding && draft && (
        <FieldForm focus submitLabel="Add step" onCancel={() => setAdding(false)}
          fields={[{ key: 'step', label: 'Step of the work', required: true }, { key: 'hazard', label: 'What could go wrong', required: true }, { key: 'control', label: 'How it is controlled', required: true }]}
          onSubmit={async body => { await api(`/safety/jhas/${jha.id}/steps`, { method: 'POST', body }); onChanged() }} />
      )}
      {jha.steps.length ? (
        <Table rows={jha.steps} columns={[
          { header: '#', cell: s => jha.steps.indexOf(s) + 1 }, { header: 'Step', cell: s => s.step }, { header: 'Hazard', cell: s => s.hazard }, { header: 'Control', cell: s => s.control },
          { header: '', cell: s => draft && <button type="button" aria-label={`Remove step ${s.step}`} disabled={removing} style={{ ...btn(), border: 'none', padding: '0 6px' }} onClick={() => void remove(s)}>✕</button> },
        ]} />
      ) : <Empty>No steps yet. A JHA needs at least one step before it can be approved.</Empty>}
    </section>
  )
}

function Jhas({ projectId }: { projectId: string }) {
  const path = `/projects/${projectId}/safety/jhas`
  const [selected, setSelected] = useState<Jha | null>(null)
  const [version, setVersion] = useState(0)
  const [error, setError] = useState('')
  const sync = async () => {
    try { const rows = await api<Jha[]>(path) ?? []; setSelected(s => s && (rows.find(r => r.id === s.id) ?? null)); setError('') }
    catch (e) { setError(errorText(e)) }
  }
  return (
    <>
      {error && <Notice kind="error">{error}</Notice>}
      <Register<Jha>
        key={version} path={path} title="Job hazard analyses" noun="JHA" empty="No JHAs yet. Write one before high-risk work starts; a permit needs it."
        fields={[{ key: 'task', label: 'Task', required: true }, { key: 'location', label: 'Location' }, { key: 'work_date', label: 'Work date', type: 'date' }, { key: 'supervisor', label: 'Supervisor' }]}
        onRow={setSelected} selectedId={selected?.id} onChanged={() => void sync()}
        columns={[
          { header: 'Task', cell: j => j.task }, { header: 'Location', cell: j => j.location ?? '—' }, { header: 'Work date', cell: j => day(j.work_date) },
          { header: 'Supervisor', cell: j => j.supervisor ?? '—' }, { header: 'Steps', cell: j => j.steps.length }, { header: 'Status', cell: j => <Status value={j.status} /> },
        ]}
        actions={[{ label: 'Approve', show: j => j.status === 'draft' && j.steps.length > 0, path: j => `/safety/jhas/${j.id}/approve` }]} />
      {selected ? <JhaSteps key={selected.id} jha={selected} onChanged={() => { setVersion(v => v + 1); void sync() }} />
        : <div style={{ ...card, fontSize: 13, color: 'var(--jarvis-ts)' }}>Select a JHA to see or add its steps.</div>}
    </>
  )
}

function Permits({ projectId }: { projectId: string }) {
  const [jhas, setJhas] = useState<Jha[]>([])
  const [error, setError] = useState('')
  useEffect(() => { api<Jha[]>(`/projects/${projectId}/safety/jhas`).then(j => setJhas(j ?? [])).catch(e => setError(errorText(e))) }, [projectId])
  return (
    <>
      {error && <Notice kind="error">{error}</Notice>}
      {!error && jhas.length === 0 && <Notice kind="info">A permit is issued against a JHA. Create one under JHAs first.</Notice>}
      <Register<Permit>
        path={`/projects/${projectId}/safety/permits`} title="Permits to work" noun="permit" empty="No permits yet."
        fields={jhas.length ? [
          { key: 'permit_type', label: 'Type', type: 'select', required: true, options: opts(['hot_work', 'confined_space', 'excavation', 'work_at_height', 'electrical_isolation', 'lifting', 'general']) },
          { key: 'jha_id', label: 'JHA', type: 'select', required: true, options: jhas.map(j => ({ value: j.id, label: `${j.task} (${j.status})` })) },
          { key: 'holder', label: 'Permit holder', required: true },
          { key: 'location', label: 'Location', required: true },
          { key: 'valid_from', label: 'Valid from', type: 'datetime-local', required: true },
          { key: 'valid_to', label: 'Valid until', type: 'datetime-local', required: true },
          { key: 'description', label: 'Work covered', type: 'textarea', required: true },
          { key: 'precautions', label: 'Precautions', type: 'textarea' },
        ] : undefined}
        columns={[
          { header: 'No.', cell: p => `PTW-${String(p.permit_no).padStart(3, '0')}` },
          { header: 'Type', cell: p => label(p.permit_type) },
          { header: 'Work', cell: p => <>{p.description}<div style={{ fontSize: 11, color: 'var(--jarvis-ts)' }}>JHA: {p.jha_task ?? '—'}{p.precautions ? ` · ${p.precautions}` : ''}</div></> },
          { header: 'Location', cell: p => p.location }, { header: 'Holder', cell: p => p.holder },
          { header: 'Valid', cell: p => `${when(p.valid_from)} to ${when(p.valid_to)}` },
          { header: 'Status', cell: p => <Status value={p.status} /> },
        ]}
        actions={[
          { label: 'Issue', show: p => p.status === 'requested', path: p => `/safety/permits/${p.id}/issue` },
          { label: 'Reject', danger: true, show: p => p.status === 'requested', path: p => `/safety/permits/${p.id}/reject`, fields: () => [] },
          { label: 'Close', show: p => p.status === 'issued' || p.status === 'expired', path: p => `/safety/permits/${p.id}/close` },
        ]} />
    </>
  )
}

const Talks = ({ projectId }: { projectId: string }) => (
  <Register<Talk>
    path={`/projects/${projectId}/safety/toolbox-talks`} title="Toolbox talks" noun="talk" empty="No toolbox talks recorded yet."
    fields={[
      { key: 'topic', label: 'Topic', required: true }, { key: 'held_on', label: 'Date', type: 'date', required: true }, { key: 'presenter', label: 'Presenter', required: true },
      { key: 'attendee_count', label: 'Number attending', type: 'number', required: true }, { key: 'attendees', label: 'Names or crews', type: 'textarea' }, { key: 'notes', label: 'Points raised', type: 'textarea' },
    ]}
    columns={[
      { header: 'Date', cell: t => day(t.held_on) }, { header: 'Topic', cell: t => t.topic }, { header: 'Presenter', cell: t => t.presenter },
      { header: 'Attended', cell: t => <>{t.attendee_count}{t.attendees && <div style={{ fontSize: 11, color: 'var(--jarvis-ts)' }}>{t.attendees}</div>}</> }, { header: 'Points raised', cell: t => t.notes ?? '—' },
    ]}
    actions={[{ label: 'Remove', danger: true, show: () => true, method: 'DELETE', path: t => `/safety/toolbox-talks/${t.id}`, fields: () => [] }]} />
)

export type WorkControlTab = 'jhas' | 'permits' | 'talks'
export function WorkControl({ projectId, tab }: { projectId: string; tab: WorkControlTab }) {
  return tab === 'jhas' ? <Jhas key={projectId} projectId={projectId} /> : tab === 'permits' ? <Permits key={projectId} projectId={projectId} /> : <Talks key={projectId} projectId={projectId} />
}
