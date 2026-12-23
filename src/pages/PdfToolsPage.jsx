import { ArrowRight, FileText, ShieldCheck } from 'lucide-react'
import { useAuth } from '../context/AuthContext.js'

export default function PdfToolsPage({ onNavigate }) {
  const auth = useAuth()
  return <div className="mx-auto w-full max-w-4xl pb-10">
    <header className="mb-5">
      <p className="flex items-center gap-2 text-[10px] font-medium uppercase tracking-[0.18em] text-nexus-cyan/75"><FileText size={14} />Documents with your assistant</p>
      <h2 className="mt-2 text-2xl font-semibold tracking-tight text-white">PDF Tools</h2>
      <p className="mt-2 max-w-2xl text-xs leading-5 text-nexus-muted">Upload a PDF in a conversation to ask questions or request a summary grounded in its contents.</p>
    </header>
    <section className="rounded-2xl border border-nexus-border bg-nexus-panel/75 p-5 shadow-glass backdrop-blur-xl sm:p-7">
      <div className="flex items-start gap-4"><span className="grid h-11 w-11 shrink-0 place-items-center rounded-xl border border-nexus-cyan/15 bg-nexus-cyan/[0.05] text-nexus-cyan"><FileText size={19} /></span><div><h3 className="text-sm font-semibold text-white">Keep document work beside the conversation</h3><p className="mt-2 text-xs leading-5 text-slate-400">PDF upload, scanned-page OCR, page-aware retrieval, and document summaries are available in AI Assistant. Documents remain tied to their account and conversation.</p></div></div>
      <div className="mt-5 flex items-start gap-2 rounded-xl border border-nexus-subtle bg-black/[0.08] p-3 text-[10px] leading-5 text-slate-500"><ShieldCheck size={14} className="mt-0.5 shrink-0 text-nexus-cyan/70" />Your existing PDF library is conversation-scoped. This page does not create a separate document store or expose files from another account.</div>
      <button type="button" onClick={() => onNavigate?.('AI Assistant')} className="mt-5 inline-flex min-h-11 items-center gap-2 rounded-lg border border-nexus-cyan/20 bg-nexus-cyan/[0.06] px-4 text-xs font-medium text-nexus-cyan transition hover:bg-nexus-cyan/10">Open AI Assistant <ArrowRight size={14} /></button>
      {auth.isLoading && <p role="status" className="mt-3 text-[10px] text-slate-600">Restoring your account session…</p>}
    </section>
  </div>
}
