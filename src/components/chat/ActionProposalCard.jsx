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

const KIND_LABEL = {
  task_status: 'Task action proposal',
  task_plan: 'Multi-task plan proposal',
  memory_save: 'Personal Memory proposal',
}

const DONE_LABEL = {
  task_status: 'Done. My Tasks and the Dashboard have been refreshed.',
  task_plan: 'Plan created. My Tasks and the Dashboard have been refreshed.',
  memory_save: 'Saved to your Personal Memory.',
}

export default function ActionProposalCard({ proposal, status = 'pending', error = '', onConfirm, onCancel }) {
  const saving = status === 'saving'
  return <section aria-label={KIND_LABEL[proposal.kind]} className="mt-3 w-full rounded-2xl border border-nexus-border border-l-4 border-l-nexus-cyan bg-nexus-elevated shadow-[0_8px_28px_rgba(0,0,0,0.35)] p-3 sm:p-4">
    <p className="text-[13px] font-semibold uppercase tracking-[0.16em] text-nexus-cyan">{KIND_LABEL[proposal.kind]} · review before confirming</p>
    <p className="mt-2 text-sm font-medium text-slate-100">{proposal.summary}</p>

    {proposal.kind === 'task_status' && proposal.existing && <dl className="mt-2">
      <div className="grid gap-1 border-t border-nexus-subtle/70 py-2 sm:grid-cols-[5.5rem_minmax(0,1fr)] sm:gap-3">
        <dt className="text-xs font-medium text-slate-500">Task</dt>
        <dd className="min-w-0 break-words text-[13px] text-slate-100">{proposal.existing.title}</dd>
      </div>
      <div className="grid gap-1 border-t border-nexus-subtle/70 py-2 sm:grid-cols-[5.5rem_minmax(0,1fr)] sm:gap-3">
        <dt className="text-xs font-medium text-slate-500">Schedule</dt>
        <dd className="min-w-0 text-[13px] text-slate-200">{dueLabel(proposal.existing.dueAt, proposal.existing.timezone)}</dd>
      </div>
      <div className="grid gap-1 border-t border-nexus-subtle/70 py-2 sm:grid-cols-[5.5rem_minmax(0,1fr)] sm:gap-3">
        <dt className="text-xs font-medium text-slate-500">Change</dt>
        <dd className="min-w-0 text-[13px] capitalize text-slate-200">{proposal.existing.status} → {proposal.targetStatus}</dd>
      </div>
    </dl>}

    {proposal.kind === 'task_plan' && <ol className="mt-2 list-decimal space-y-1 pl-5">
      {(proposal.tasks ?? []).map((task, index) => <li key={index} className="text-[13px] text-slate-200">
        <span className="text-slate-100">{task.title}</span>
        <span className="text-slate-500"> · {dueLabel(task.dueAt, task.timezone)}</span>
        {task.description && <span className="block text-slate-400">{task.description}</span>}
      </li>)}
    </ol>}

    {proposal.kind === 'memory_save' && <p className="mt-2 rounded-lg border border-nexus-subtle/70 px-3 py-2 text-[13px] text-slate-100">{proposal.memoryContent}</p>}

    {status === 'saved' && <p role="status" className="mt-3 text-xs text-emerald-300">{DONE_LABEL[proposal.kind]}</p>}
    {status === 'cancelled' && <p role="status" className="mt-3 text-xs text-slate-500">Action cancelled. Nothing was changed.</p>}
    {error && <p role="alert" className="mt-3 text-xs text-rose-300">{error}</p>}
    {(status === 'pending' || saving) && <p role={saving ? 'status' : undefined} className="mt-3 text-xs text-slate-500">{saving ? 'Executing your confirmed action…' : 'Nothing happens until you confirm.'}</p>}
    {status !== 'saved' && status !== 'cancelled' && <div className="mt-3 flex flex-wrap gap-2">
      <button type="button" disabled={saving} onClick={onConfirm} className="inline-flex min-h-10 items-center gap-2 rounded-lg border border-nexus-cyan/30 bg-nexus-cyan/10 px-3 text-xs font-medium text-slate-100 hover:bg-nexus-cyan/15 disabled:cursor-wait disabled:opacity-50">
        {saving ? <LoaderCircle size={14} className="animate-spin" /> : <Check size={14} />}Confirm
      </button>
      <button type="button" disabled={saving} onClick={onCancel} className="inline-flex min-h-10 items-center gap-2 rounded-lg border border-nexus-subtle px-3 text-xs text-slate-400 hover:bg-white/[0.04] disabled:opacity-50"><X size={14} />Cancel</button>
    </div>}
  </section>
}
