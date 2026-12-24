import { Check, LoaderCircle, X } from 'lucide-react'

function dueLabel(dueAt, timezone) {
  if (!dueAt) return 'No due date or time'
  try {
    return new Intl.DateTimeFormat(undefined, {
      timeZone: timezone,
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(new Date(dueAt))
  } catch {
    return 'Due date unavailable'
  }
}

function Change({ label, current, proposed }) {
  return <div className="grid gap-1 border-t border-nexus-subtle/70 py-2 sm:grid-cols-[5.5rem_minmax(0,1fr)] sm:gap-3">
    <dt className="text-xs font-medium text-slate-500">{label}</dt>
    <dd className="min-w-0 text-[13px] text-slate-200">
      <span className="break-words text-slate-500">{current}</span>
      <span aria-hidden="true" className="mx-2 text-nexus-cyan">→</span>
      <span className="break-words text-slate-100">{proposed}</span>
    </dd>
  </div>
}

export default function TaskEditProposalCard({ proposal, status = 'pending', error = '', onConfirm, onCancel }) {
  const saving = status === 'saving'
  const current = proposal.existing
  const dueChanged = Object.hasOwn(proposal.updates, 'dueAt')
  const nextDue = dueChanged ? proposal.updates.dueAt : current.dueAt
  const nextTimezone = proposal.updates.timezone ?? current.timezone
  return <section aria-label="Proposed task edit" className="mt-3 w-full rounded-2xl border border-nexus-border border-l-4 border-l-nexus-cyan bg-nexus-elevated shadow-[0_8px_28px_rgba(0,0,0,0.35)] p-3 sm:p-4">
    <p className="text-[13px] font-semibold uppercase tracking-[0.16em] text-nexus-cyan">Task edit proposal · review before saving</p>
    <dl className="mt-2">
      {Object.hasOwn(proposal.updates, 'title') && <Change label="Title" current={current.title} proposed={proposal.updates.title} />}
      {Object.hasOwn(proposal.updates, 'description') && <Change label="Notes" current={current.description || 'No notes'} proposed={proposal.updates.description || 'No notes'} />}
      {dueChanged && <Change
        label="Schedule"
        current={dueLabel(current.dueAt, current.timezone)}
        proposed={dueLabel(nextDue, nextTimezone)}
      />}
    </dl>
    {status === 'saved' && <p role="status" className="mt-3 text-xs text-emerald-300">Task updated. My Tasks and the Dashboard have been refreshed.</p>}
    {status === 'cancelled' && <p role="status" className="mt-3 text-xs text-slate-500">Edit cancelled. The task was not changed.</p>}
    {error && <p role="alert" className="mt-3 text-xs text-rose-300">{error}</p>}
    {(status === 'pending' || saving) && <p role={saving ? 'status' : undefined} className="mt-3 text-xs text-slate-500">{saving ? 'Saving your confirmed changes…' : 'Nothing changes until you confirm.'}</p>}
    {status !== 'saved' && status !== 'cancelled' && <div className="mt-3 flex flex-wrap gap-2">
      <button type="button" disabled={saving} onClick={onConfirm} className="inline-flex min-h-10 items-center gap-2 rounded-lg border border-nexus-cyan/30 bg-nexus-cyan/10 px-3 text-xs font-medium text-cyan-100 hover:bg-nexus-cyan/15 disabled:cursor-wait disabled:opacity-50">
        {saving ? <LoaderCircle size={14} className="animate-spin" /> : <Check size={14} />}Confirm and update
      </button>
      <button type="button" disabled={saving} onClick={onCancel} className="inline-flex min-h-10 items-center gap-2 rounded-lg border border-nexus-subtle px-3 text-xs text-slate-400 hover:bg-white/[0.04] disabled:opacity-50"><X size={14} />Cancel</button>
    </div>}
  </section>
}
