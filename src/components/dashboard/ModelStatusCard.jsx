import { useEffect, useState } from 'react'
import { ArrowUpRight, Cpu } from 'lucide-react'
import GlassCard from '../ui/GlassCard.jsx'
import { fetchWorkspaceProviderStatus } from '../../lib/api.js'

function statusLabel(provider) {
  const when = provider.last_checked_at
    ? ` at ${new Date(provider.last_checked_at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`
    : ''
  if (provider.last_status === 'ok') return `Last known: worked on a real request${when}`
  if (provider.last_status === 'error') return `Last known: failed (${String(provider.last_category || 'unavailable').replaceAll('_', ' ')})${when} — a fallback provider may still be answering`
  if (provider.configuration_status === 'configured') return 'Configured · not used yet since server start'
  if (provider.configuration_status === 'unsupported_configuration') return 'Unsupported server configuration'
  return 'Not configured'
}

export default function ModelStatusCard({ onNavigate, authenticated = false, authLoading = false }) {
  const [snapshot, setSnapshot] = useState(null)
  useEffect(() => {
    if (authLoading || !authenticated) {
      setSnapshot(null)
      return undefined
    }
    const controller = new AbortController()
    setSnapshot({ loading: true, status: null, error: null })
    fetchWorkspaceProviderStatus({ signal: controller.signal }).then((status) => {
      if (!controller.signal.aborted) setSnapshot({ loading: false, status, error: null })
    }).catch((error) => {
      if (!controller.signal.aborted) setSnapshot({ loading: false, status: null, error: error.message })
    })
    return () => controller.abort()
  }, [authLoading, authenticated])

  const providers = snapshot?.status ? [
    { title: 'Default chat', ...snapshot.status.chat },
  ] : []
  return (
    <GlassCard className="h-full overflow-hidden p-4 sm:p-5">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3"><span className="grid h-9 w-9 place-items-center rounded-xl bg-nexus-cyan/10 text-nexus-cyan"><Cpu size={17} /></span><div><h3 className="text-sm font-medium text-slate-100">Provider configuration</h3><p className="mt-1 text-[11px] text-slate-500">Default chat provider · availability is not live-tested</p></div></div>
        <span className="rounded-full border border-slate-400/15 bg-white/[0.03] px-2 py-1 text-[9px] text-slate-400">No live checks</span>
      </div>
      {authLoading ? <p role="status" className="py-4 text-xs text-slate-500">Restoring account…</p>
        : !authenticated ? <p className="py-4 text-xs text-slate-500">Sign in or continue as a guest to view server configuration.</p>
          : snapshot?.loading ? <p role="status" className="py-4 text-xs text-slate-500">Loading server configuration…</p>
            : snapshot?.error ? <p role="alert" className="py-4 text-xs text-rose-300">{snapshot.error}</p>
              : <div className="divide-y divide-white/[0.055]">{providers.map((provider) => (
                <div key={provider.title} className="flex flex-wrap items-center gap-3 py-3 first:pt-1 last:pb-0">
                  <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg border border-nexus-subtle bg-white/[0.025] text-slate-300"><Cpu size={14} /></span>
                  <span className="min-w-0 flex-1"><span className="block text-[11px] font-medium text-slate-300">{provider.title}: {provider.provider_id || 'Unavailable'}</span><span className="mt-1 block break-all text-[9px] text-slate-500">{provider.model_id || statusLabel(provider)}</span><span className="mt-1 block text-[9px] text-slate-600">{statusLabel(provider)}</span></span>
                </div>
              ))}</div>}
      <button type="button" onClick={() => onNavigate('AI Assistant')} className="mt-4 flex min-h-11 w-full items-center justify-center gap-1 rounded-lg border border-nexus-subtle bg-white/[0.02] py-2 text-[10px] text-slate-500 transition hover:border-nexus-cyan/20 hover:text-nexus-cyan">Choose model in AI Assistant<ArrowUpRight size={12} /></button>
    </GlassCard>
  )
}
