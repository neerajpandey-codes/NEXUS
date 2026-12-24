import { Check, LoaderCircle, X } from 'lucide-react'

function dueLabel(proposal) {
  if (!proposal.dueAt) return 'No due date or time'
  try {
    return new Intl.DateTimeFormat(undefined, {
      timeZone: proposal.timezone,
      dateStyle: 'full',
      timeStyle: 'short',
    }).format(new Date(proposal.dueAt))
  } catch {
    return 'Due date unavailable'
  }
}

export default function TaskProposalCard({ proposal, status = 'pending', error = '', onConfirm, onCancel }) {
  const saving = status === 'saving'
  return <section aria-label="Proposed task" className="mt-3 w-full rounded-2xl border border-nexus-border border-l-4 border-l-nexus-cyan bg-nexus-elevated shadow-[0_8px_28px_rgba(0,0,0,0.35)] p-3 sm:p-4">
    <p className="text-[13px] font-semibold uppercase tracking-[0.16em] text-nexus-cyan">Task proposal · review before saving</p>
    <h3 className="mt-2 break-words text-sm font-semibold text-slate-100">{proposal.title}</h3>
    {proposal.description && <p className="mt-1 whitespace-pre-wrap break-words text-xs leading-5 text-slate-400">{proposal.description}</p>}
    <dl className="mt-3 grid gap-1 text-[13px] text-slate-300">
      <div><dt className="inline text-slate-500">Date and time: </dt><dd className="inline">{dueLabel(proposal)}</dd></div>
      <div><dt className="inline text-slate-500">Time zone: </dt><dd className="inline break-all">{proposal.timezone}</dd></div>
    </dl>
    {status === 'saved' && <p role="status" className="mt-3 inline-flex items-center gap-2 text-xs text-emerald-300"><Check size={14} />Task saved. You can find it in My Tasks.</p>}
    {status === 'cancelled' && <p role="status" className="mt-3 text-xs text-slate-500">Proposal cancelled. No task was saved.</p>}
    {error && <p role="alert" className="mt-3 text-xs text-rose-300">{error}</p>}
    {(status === 'pending' || status === 'saving') && <p role={saving ? 'status' : undefined} className="mt-3 text-xs text-slate-500">{saving ? 'Saving your confirmed task…' : 'Nothing is saved until you confirm.'}</p>}
    {status !== 'saved' && status !== 'cancelled' && <div className="mt-3 flex flex-wrap gap-2">
      <button type="button" disabled={saving} onClick={onConfirm} className="inline-flex min-h-10 items-center gap-2 rounded-lg border border-nexus-cyan/30 bg-nexus-cyan/10 px-3 text-xs font-medium text-cyan-100 hover:bg-nexus-cyan/15 disabled:cursor-wait disabled:opacity-50">
        {saving ? <LoaderCircle size={14} className="animate-spin" /> : <Check size={14} />}Confirm and save
      </button>
      <button type="button" disabled={saving} onClick={onCancel} className="inline-flex min-h-10 items-center gap-2 rounded-lg border border-nexus-subtle px-3 text-xs text-slate-400 hover:bg-white/[0.04] disabled:opacity-50"><X size={14} />Cancel</button>
    </div>}
  </section>
}
