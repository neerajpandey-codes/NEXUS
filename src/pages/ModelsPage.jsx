import { useEffect, useMemo, useState } from 'react'
import { Check, Cpu, Search, ShieldCheck } from 'lucide-react'
import GlassCard from '../components/ui/GlassCard.jsx'
import { useAuth } from '../context/AuthContext.js'
import useSettingsPreferences from '../hooks/useSettingsPreferences.js'
import { fetchChatModelRegistry } from '../lib/api.js'
import { resolveSelectedChatModel } from '../lib/chatModelSelection.js'

export default function ModelsPage() {
  const { isLoading: authLoading, isAuthenticated, userId } = useAuth()
  const [preferences, setPreferences] = useSettingsPreferences()
  const [query, setQuery] = useState('')
  const [snapshot, setSnapshot] = useState(null)

  useEffect(() => {
    if (authLoading || !isAuthenticated || !userId) {
      setSnapshot(null)
      return undefined
    }
    const controller = new AbortController()
    setSnapshot({ userId, loading: true, error: '', registry: null })
    fetchChatModelRegistry({ signal: controller.signal }).then((registry) => {
      if (!controller.signal.aborted) setSnapshot({ userId, loading: false, error: '', registry })
    }).catch((error) => {
      if (!controller.signal.aborted) setSnapshot({ userId, loading: false, error: error.message, registry: null })
    })
    return () => controller.abort()
  }, [authLoading, isAuthenticated, userId])

  const current = snapshot?.userId === userId ? snapshot : null
  const registryLoading = authLoading || Boolean(isAuthenticated && (!current || current.loading))
  const registry = current?.registry
  const configuredModels = registry?.models.filter((model) => model.configured) ?? []
  const filteredModels = useMemo(() => (registry?.models ?? []).filter((model) =>
    `${model.displayName} ${model.providerName} ${model.modelId}`.toLowerCase().includes(query.toLowerCase()),
  ), [registry, query])
  const selectedModel = resolveSelectedChatModel(registry, preferences.general.chatModelId)
  const selectedModelId = selectedModel.selectionId
  const selectedUnavailable = selectedModel.unavailable

  const selectModel = (selectionId) => setPreferences((value) => ({
    ...value,
    general: { ...value.general, chatModelId: selectionId },
  }))

  return (
    <div className="mx-auto w-full max-w-6xl pb-10">
      <div className="mb-6 flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
        <div><p className="text-[10px] font-medium uppercase tracking-[0.2em] text-nexus-cyan/70">Server model registry</p><h1 className="mt-2 text-2xl font-semibold tracking-tight text-white">AI Models</h1><p className="mt-2 max-w-2xl text-xs leading-5 text-nexus-muted">Only server-configured models can be selected. Configuration does not verify live provider availability.</p></div>
        <label className="flex h-11 items-center gap-2 rounded-lg border border-nexus-subtle bg-black/10 px-3 text-slate-500 sm:w-60"><Search size={14} aria-hidden="true" /><input value={query} onChange={(event) => setQuery(event.target.value)} aria-label="Search configured chat models" placeholder="Search registry" className="w-full bg-transparent text-xs text-slate-200 outline-none placeholder:text-slate-600" /></label>
      </div>

      <GlassCard className="mb-5 p-4 sm:p-5" aria-live="polite">
        <div className="flex items-start gap-3"><span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl border border-nexus-cyan/15 bg-nexus-cyan/[0.08] text-nexus-cyan"><ShieldCheck size={18} /></span><div className="min-w-0 flex-1"><p className="text-[9px] font-medium uppercase tracking-[0.16em] text-nexus-cyan/75">Active chat model</p>
          {registryLoading ? <p role="status" className="mt-2 text-xs text-slate-400">Loading your server model registry…</p>
            : !isAuthenticated ? <p className="mt-2 text-xs text-slate-400">Sign in or continue as a guest to view configured models.</p>
              : current?.error ? <p role="alert" className="mt-2 text-xs text-rose-300">{current.error}</p>
                : selectedUnavailable ? <p role="status" className="mt-2 text-xs text-amber-200">Your previously selected model is no longer configured. Choose a configured model below.</p>
                  : <><p className="mt-1 break-all text-sm font-medium text-white">{configuredModels.find((model) => model.selectionId === selectedModelId)?.displayName ?? 'No configured model selected'}</p><p className="mt-1 text-[10px] text-slate-500">Selection is saved in this account’s preferences. Provider availability is not live-verified.</p></>}
        </div></div>
      </GlassCard>

      {!authLoading && !isAuthenticated ? null : registryLoading ? null : current?.error ? null : <>
        <section aria-labelledby="providers-title" className="mb-5"><h2 id="providers-title" className="mb-3 text-xs font-medium text-slate-200">Supported providers</h2><div className="grid grid-cols-1 gap-3 sm:grid-cols-2">{registry?.providers.map((provider) => <GlassCard key={provider.providerId} className="p-4"><div className="flex items-center justify-between gap-3"><p className="text-xs font-medium text-slate-200">{provider.displayName}</p><span className={`rounded-full border px-2 py-1 text-[9px] ${provider.configured ? 'border-emerald-300/15 text-emerald-200' : 'border-slate-400/15 text-slate-500'}`}>{provider.configured ? 'Configured · not live-verified' : 'Not configured'}</span></div><p className="mt-2 text-[10px] leading-4 text-slate-500">{provider.configurationMessage}</p><p className="mt-2 text-[10px] leading-4 text-slate-400">{provider.lastStatus === 'ok' ? `Last known: worked${provider.lastLatencyMs != null ? ` in ${(provider.lastLatencyMs / 1000).toFixed(1)}s` : ''}${provider.lastFallbackUsed ? ' (via fallback)' : ''} \u00b7 ${new Date(provider.lastCheckedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : provider.lastStatus === 'error' ? `Last known: failed (${String(provider.lastCategory || 'unavailable').replaceAll('_', ' ')}) \u00b7 ${new Date(provider.lastCheckedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : 'Last known: not used yet since server start.'} Status comes from real requests, not a live probe.</p></GlassCard>)}</div></section>
        <section aria-labelledby="models-title"><div className="mb-3 flex items-end justify-between gap-3"><div><h2 id="models-title" className="text-xs font-medium text-slate-200">Configured model entries</h2><p className="mt-1 text-[10px] text-slate-500">Only entries verified as configured by the backend are selectable.</p></div></div>
          {filteredModels.length ? <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">{filteredModels.map((model) => {
            const selected = model.configured && model.selectionId === selectedModelId
            return <GlassCard key={model.selectionId} className="flex h-full flex-col p-4 sm:p-5"><div className="flex items-start justify-between gap-3"><span className="grid h-10 w-10 place-items-center rounded-xl border border-nexus-cyan/15 bg-nexus-cyan/[0.08] text-nexus-cyan"><Cpu size={18} /></span><span className={`rounded-full border px-2 py-1 text-[9px] ${model.configured ? 'border-emerald-300/15 text-emerald-200' : 'border-amber-300/15 text-amber-200'}`}>{model.configured ? 'Configured' : 'Not configured'}</span></div><p className="mt-4 text-[9px] uppercase tracking-wide text-slate-600">{model.providerName}</p><h3 className="mt-1 break-all text-sm font-medium text-white">{model.displayName}</h3><p className="mt-2 break-all text-[10px] text-slate-500">Model ID: {model.modelId}</p><p className="mt-3 text-[10px] leading-4 text-slate-500">Capabilities: {model.capabilities.join(', ')}. Availability is not live-verified.</p><button type="button" disabled={!model.configured} aria-pressed={selected} onClick={() => selectModel(model.selectionId)} className="mt-auto inline-flex min-h-11 items-center justify-center gap-2 pt-4 text-[10px] text-nexus-cyan enabled:hover:text-white disabled:cursor-not-allowed disabled:text-slate-600">{selected ? <><Check size={13} />Selected for chat</> : model.configured ? 'Use in chat' : 'Server setup required'}</button></GlassCard>
          })}</div> : <GlassCard className="p-8 text-center text-xs text-slate-500">{registry?.models.length ? 'No registry entries match your search.' : 'No model IDs are configured on the server yet.'}</GlassCard>}
        </section>
      </>}
    </div>
  )
}
