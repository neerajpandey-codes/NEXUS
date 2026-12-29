import { Check, GraduationCap, LoaderCircle, X } from 'lucide-react'

export default function StudyProposalCard({ proposal, status = 'pending', error = '', onConfirm, onCancel, onOpenStudy }) {
  const saving = status === 'saving'
  return <section aria-label="Proposed study session" className="mt-3 w-full rounded-2xl border border-nexus-border border-l-4 border-l-nexus-cyan bg-nexus-elevated shadow-[0_8px_28px_rgba(0,0,0,0.35)] p-4 sm:p-5">
    <p className="flex items-center gap-2 text-sm font-semibold uppercase tracking-[0.16em] text-nexus-cyan"><GraduationCap size={15} />Study Session · review before starting</p>
    <h3 className="mt-2 break-words text-sm font-semibold text-slate-100">{proposal.topic}</h3>
    <dl className="mt-3 grid gap-1 text-sm text-slate-300">
      <div><dt className="inline text-slate-500">Study time: </dt><dd className="inline">{proposal.durationMinutes} minutes</dd></div>
      <div><dt className="inline text-slate-500">Includes: </dt><dd className="inline">AI notes, timer, 5-question quiz and a report</dd></div>
    </dl>
    {status === 'saved' && <p role="status" className="mt-3 inline-flex items-center gap-2 text-xs text-emerald-300"><Check size={14} />Study Session created.</p>}
    {status === 'cancelled' && <p role="status" className="mt-3 text-xs text-slate-500">Proposal cancelled. No study session was created.</p>}
    {error && <p role="alert" className="mt-3 text-xs text-rose-300">{error}</p>}
    {(status === 'pending' || status === 'saving') && <p role={saving ? 'status' : undefined} className="mt-3 text-xs text-slate-500">{saving ? 'Creating your study pack — notes and quiz are being prepared…' : 'Nothing is created until you confirm.'}</p>}
    {status === 'saved' && onOpenStudy && <div className="mt-3">
      <button type="button" onClick={onOpenStudy} className="inline-flex min-h-11 items-center gap-2 rounded-lg border border-nexus-cyan/30 bg-nexus-cyan/10 px-3 text-xs font-medium text-cyan-100 hover:bg-nexus-cyan/15"><GraduationCap size={14} />Open Study Session</button>
    </div>}
    {status !== 'saved' && status !== 'cancelled' && <div className="mt-3 flex flex-wrap gap-2">
      <button type="button" disabled={saving} onClick={onConfirm} className="inline-flex min-h-11 items-center gap-2 rounded-lg border border-nexus-cyan/30 bg-nexus-cyan/10 px-3 text-xs font-medium text-cyan-100 hover:bg-nexus-cyan/15 disabled:cursor-wait disabled:opacity-50">
        {saving ? <LoaderCircle size={14} className="animate-spin" /> : <Check size={14} />}Confirm and start
      </button>
      <button type="button" disabled={saving} onClick={onCancel} className="inline-flex min-h-11 items-center gap-2 rounded-lg border border-nexus-subtle px-3 text-xs text-slate-400 hover:bg-white/[0.04] disabled:opacity-50"><X size={14} />Cancel</button>
    </div>}
  </section>
}
