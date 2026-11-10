import { ArrowUpRight, Cpu } from 'lucide-react'
import GlassCard from '../ui/GlassCard.jsx'

const integrations = [
  { name: 'Gemini chat', detail: 'Backend chat integration' },
  { name: 'Image generation', detail: 'Provider selected server-side' },
]

export default function ModelStatusCard({ onNavigate }) {
  return (
    <GlassCard className="h-full overflow-hidden p-4 sm:p-5">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3"><span className="grid h-9 w-9 place-items-center rounded-xl bg-nexus-cyan/10 text-nexus-cyan"><Cpu size={17} /></span><div><h3 className="text-sm font-medium text-slate-100">Provider integrations</h3><p className="mt-1 text-[11px] text-slate-500">Live availability is not checked here</p></div></div>
        <span className="rounded-full border border-slate-400/15 bg-white/[0.03] px-2 py-1 text-[9px] text-slate-400">Not verified live</span>
      </div>
      <div className="divide-y divide-white/[0.055]">
        {integrations.map((integration) => (
          <div key={integration.name} className="flex items-center gap-3 py-3 first:pt-1 last:pb-0">
            <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg border border-white/[0.06] bg-white/[0.025] text-slate-300"><Cpu size={14} /></span>
            <span className="min-w-0 flex-1"><span className="block truncate text-[11px] font-medium text-slate-300">{integration.name}</span><span className="mt-1 block text-[9px] text-slate-600">{integration.detail}</span></span>
            <span className="text-[9px] text-slate-500">Status unknown</span>
          </div>
        ))}
      </div>
      <button type="button" onClick={() => onNavigate('Models')} className="mt-4 flex min-h-11 w-full items-center justify-center gap-1 rounded-lg border border-white/[0.06] bg-white/[0.02] py-2 text-[10px] text-slate-500 transition hover:border-nexus-cyan/20 hover:text-nexus-cyan">Manage models<ArrowUpRight size={12} /></button>
    </GlassCard>
  )
}
