import { LoaderCircle, Trash2, X } from 'lucide-react'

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

export default function TaskDeleteProposalCard({ proposal, status = 'pending', error = '', onConfirm, onCancel }) {
  const saving = status === 'saving'
  const current = proposal.existing
  return <section aria-label="Proposed task deletion" className="mt-3 w-full rounded-2xl border border-nexus-border border-l-4 border-l-rose-400/70 bg-nexus-elevated shadow-[0_8px_28px_rgba(0,0,0,0.35)] p-3 sm:p-4">
    <p className="text-[13px] font-semibold uppercase tracking-[0.16em] text-rose-200">Task delete proposal · review before deleting</p>
    <dl className="mt-2">
      <div className="grid gap-1 border-t border-nexus-subtle/70 py-2 sm:grid-cols-[5.5rem_minmax(0,1fr)] sm:gap-3">
        <dt className="text-xs font-medium text-slate-500">Task</dt>
        <dd className="min-w-0 break-words text-[13px] text-slate-100">{current.title}</dd>
      </div>
      <div className="grid gap-1 border-t border-nexus-subtle/70 py-2 sm:grid-cols-[5.5rem_minmax(0,1fr)] sm:gap-3">
        <dt className="text-xs font-medium text-slate-500">Schedule</dt>
        <dd className="min-w-0 text-[13px] text-slate-200">{dueLabel(current.dueAt, current.timezone)}</dd>
      </div>
      <div className="grid gap-1 border-t border-nexus-subtle/70 py-2 sm:grid-cols-[5.5rem_minmax(0,1fr)] sm:gap-3">
        <dt className="text-xs font-medium text-slate-500">Status</dt>
        <dd className="min-w-0 text-[13px] capitalize text-slate-200">{current.status}</dd>
      </div>
    </dl>
    {status === 'saved' && <p role="status" className="mt-3 text-xs text-emerald-300">Task deleted. My Tasks and the Dashboard have been refreshed.</p>}
    {status === 'cancelled' && <p role="status" className="mt-3 text-xs text-slate-500">Deletion cancelled. The task was not deleted.</p>}
    {error && <p role="alert" className="mt-3 text-xs text-rose-300">{error}</p>}
    {(status === 'pending' || saving) && <p role={saving ? 'status' : undefined} className="mt-3 text-xs text-slate-500">{saving ? 'Deleting your confirmed task…' : 'Nothing is deleted until you confirm. Deletion cannot be undone.'}</p>}
    {status !== 'saved' && status !== 'cancelled' && <div className="mt-3 flex flex-wrap gap-2">
      <button type="button" disabled={saving} onClick={onConfirm} className="inline-flex min-h-10 items-center gap-2 rounded-lg border border-rose-400/30 bg-rose-400/10 px-3 text-xs font-medium text-rose-100 hover:bg-rose-400/15 disabled:cursor-wait disabled:opacity-50">
        {saving ? <LoaderCircle size={14} className="animate-spin" /> : <Trash2 size={14} />}Confirm delete
      </button>
      <button type="button" disabled={saving} onClick={onCancel} className="inline-flex min-h-10 items-center gap-2 rounded-lg border border-nexus-subtle px-3 text-xs text-slate-400 hover:bg-white/[0.04] disabled:opacity-50"><X size={14} />Cancel</button>
    </div>}
  </section>
}
