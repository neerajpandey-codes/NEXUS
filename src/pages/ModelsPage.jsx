import { useEffect, useMemo, useState } from 'react'
import { motion } from 'framer-motion'
import { Cpu, Search, ShieldCheck } from 'lucide-react'
import GlassCard from '../components/ui/GlassCard.jsx'
import { useAuth } from '../context/AuthContext.js'
import { fetchConfiguredChatModel } from '../lib/api.js'
import { aiModels } from '../data/phase7Data.js'

const filters = ['All models', 'General', 'Reasoning', 'Creative', 'Code']
const iconTones = { cyan: 'bg-cyan-400/10 text-cyan-300 border-cyan-300/15', purple: 'bg-purple-400/10 text-purple-300 border-purple-300/15', blue: 'bg-indigo-400/10 text-indigo-300 border-indigo-300/15', green: 'bg-emerald-400/10 text-emerald-300 border-emerald-300/15', pink: 'bg-pink-400/10 text-pink-300 border-pink-300/15', amber: 'bg-amber-400/10 text-amber-300 border-amber-300/15' }

function ConfiguredModel({ model, loading, error, authenticated }) {
  return (
    <GlassCard className="mb-6 p-5" aria-live="polite">
      <div className="flex items-start gap-3">
        <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl border border-nexus-cyan/15 bg-nexus-cyan/[0.08] text-nexus-cyan"><ShieldCheck size={18} /></span>
        <div className="min-w-0 flex-1">
          <p className="text-[9px] font-medium uppercase tracking-[0.16em] text-nexus-cyan/75">Backend chat configuration</p>
          {loading ? <p role="status" className="mt-2 text-xs text-slate-400">Loading the configured chat model…</p> : null}
          {!loading && !authenticated ? <p className="mt-2 text-xs text-slate-400">Sign in or continue as a guest to view the server-configured chat model.</p> : null}
          {!loading && authenticated && error ? <p role="alert" className="mt-2 text-xs text-rose-300">{error}</p> : null}
          {!loading && authenticated && !error && model ? <>
            <h2 className="mt-1 break-all text-base font-medium text-white">{model.modelId}</h2>
            <p className="mt-1 text-[10px] text-slate-400">Provider: {model.provider} · Configured on the server</p>
            <p className="mt-2 text-[10px] text-slate-500">This identifies backend configuration; it does not verify live provider availability.</p>
          </> : null}
        </div>
      </div>
    </GlassCard>
  )
}

function CatalogCard({ model, index }) {
  const Icon = model.icon
  return (
    <motion.div initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: index * 0.04 }} whileHover={{ y: -2 }}>
      <GlassCard className="relative flex h-full flex-col overflow-hidden p-5">
        <div className="flex items-start justify-between gap-3">
          <span className={`grid h-11 w-11 place-items-center rounded-xl border ${iconTones[model.color]}`}><Icon size={19} strokeWidth={1.7} /></span>
          <span className="rounded-full border border-amber-400/15 bg-amber-400/[0.05] px-2 py-1 text-[9px] text-amber-200/80">Illustrative · not configured</span>
        </div>
        <div className="mt-4"><div className="text-[9px] uppercase tracking-[0.14em] text-slate-600">{model.provider}</div><h3 className="mt-1 text-base font-medium text-white">{model.name}</h3><p className="mt-2 text-[11px] leading-5 text-slate-400">Catalog example only. This entry is not selected by or connected to the NEXUS backend.</p></div>
      </GlassCard>
    </motion.div>
  )
}

export default function ModelsPage() {
  const { isLoading: authLoading, isAuthenticated, userId } = useAuth()
  const [filter, setFilter] = useState('All models')
  const [query, setQuery] = useState('')
  const [configuredModel, setConfiguredModel] = useState(null)
  const [modelError, setModelError] = useState('')
  const [modelLoading, setModelLoading] = useState(false)
  const [loadedUserId, setLoadedUserId] = useState(null)

  useEffect(() => {
    if (authLoading) return undefined
    if (!isAuthenticated || !userId) {
      setConfiguredModel(null)
      setModelError('')
      setLoadedUserId(null)
      setModelLoading(false)
      return undefined
    }

    const controller = new AbortController()
    setConfiguredModel(null)
    setModelError('')
    setModelLoading(true)
    setLoadedUserId(null)
    fetchConfiguredChatModel({ signal: controller.signal })
      .then((model) => {
        if (!controller.signal.aborted) {
          setConfiguredModel(model)
          setLoadedUserId(userId)
        }
      })
      .catch((error) => {
        if (!controller.signal.aborted) {
          setConfiguredModel(null)
          setModelError(error.message || 'The configured chat model could not be loaded.')
          setLoadedUserId(userId)
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setModelLoading(false)
      })
    return () => controller.abort()
  }, [authLoading, isAuthenticated, userId])

  const models = useMemo(() => aiModels.filter((model) =>
    (filter === 'All models' || model.category === filter)
    && `${model.name} ${model.provider}`.toLowerCase().includes(query.toLowerCase()),
  ), [filter, query])
  const currentModel = loadedUserId === userId ? configuredModel : null
  const currentError = loadedUserId === userId ? modelError : ''
  const currentLoading = authLoading || (isAuthenticated && Boolean(userId) && (modelLoading || loadedUserId !== userId))

  return (
    <div className="mx-auto w-full max-w-6xl pb-10">
      <div className="mb-6 flex flex-col justify-between gap-4 sm:flex-row sm:items-end"><div><p className="text-[10px] font-medium uppercase tracking-[0.2em] text-nexus-cyan/70">Intelligence library</p><h1 className="mt-2 text-2xl font-semibold tracking-tight text-white">AI Models</h1><p className="mt-2 max-w-lg text-xs leading-5 text-nexus-muted">View the model configured for NEXUS chat. Other entries are illustrative catalog examples, not available backend choices.</p></div><div className="flex items-center gap-2 rounded-xl border border-white/[0.07] bg-white/[0.025] px-3 py-2.5 text-[10px] text-slate-500"><Cpu size={14} className="text-nexus-cyan" />Server-selected model</div></div>
      <ConfiguredModel model={currentModel} loading={currentLoading} error={currentError} authenticated={isAuthenticated && Boolean(userId)} />
      <div className="mb-4 flex items-center gap-2 text-[10px] text-slate-500"><Cpu size={13} className="text-amber-300" />Illustrative catalog — selection does not change backend configuration</div>
      <GlassCard className="mb-5 flex flex-col gap-3 p-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex gap-1 overflow-x-auto pb-0.5" role="group" aria-label="Filter illustrative models">{filters.map((item) => <button key={item} type="button" aria-pressed={filter === item} onClick={() => setFilter(item)} className={`min-h-11 whitespace-nowrap rounded-lg px-3 py-2 text-[10px] transition ${filter === item ? 'bg-white/[0.08] text-white' : 'text-slate-500 hover:text-slate-200'}`}>{item}</button>)}</div>
        <label className="flex h-11 items-center gap-2 rounded-lg border border-white/[0.07] bg-black/10 px-3 text-slate-600 sm:w-52"><Search size={13} /><input value={query} onChange={(event) => setQuery(event.target.value)} aria-label="Search illustrative models" placeholder="Find a catalog entry…" className="w-full bg-transparent text-[10px] text-slate-200 outline-none placeholder:text-slate-600" /></label>
      </GlassCard>
      {models.length ? <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">{models.map((model, index) => <CatalogCard key={model.id} model={model} index={index} />)}</div> : <GlassCard className="p-10 text-center text-xs text-slate-500">No illustrative entries match your search.</GlassCard>}
    </div>
  )
}
