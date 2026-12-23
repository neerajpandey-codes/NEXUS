import { useEffect, useState } from 'react'
import { useRef } from 'react'
import { Code2, LoaderCircle, RotateCcw, Sparkles } from 'lucide-react'
import ChatMarkdown from '../components/chat/ChatMarkdown.jsx'
import GuestChatQuotaGate from '../components/chat/GuestChatQuotaGate.jsx'
import { useAuth } from '../context/AuthContext.js'
import useSettingsPreferences from '../hooks/useSettingsPreferences.js'
import { CODING_LANGUAGES, CODING_MODES, validateCodingAssistantInput } from '../lib/codingAssistant.js'
import { fetchChatModelRegistry, fetchChatQuota, GuestChatQuotaError, sendCodingAssistantRequest } from '../lib/api.js'
import { resolveSelectedChatModel } from '../lib/chatModelSelection.js'

const inputClass = 'nexus-control w-full rounded-xl border border-nexus-subtle bg-nexus-input/80 px-4 py-3 text-sm text-slate-100 outline-none transition placeholder:text-slate-600 focus:border-nexus-cyan/40 focus:ring-2 focus:ring-nexus-cyan/10'
const buttonClass = 'inline-flex min-h-11 items-center justify-center gap-2 rounded-xl border border-nexus-subtle px-4 text-sm text-slate-200 transition hover:border-nexus-border hover:bg-white/[0.05] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nexus-cyan/60 disabled:cursor-not-allowed disabled:opacity-50'

function AccessGate({ loading, onNavigate }) {
  return <section role={loading ? 'status' : undefined} className="mx-auto flex min-h-[360px] max-w-2xl flex-col items-center justify-center rounded-2xl border border-nexus-subtle bg-nexus-panel/75 p-8 text-center shadow-glass">
    <Code2 className="mb-4 text-nexus-cyan" size={30} aria-hidden="true" />
    <h2 className="text-xl font-semibold text-white">{loading ? 'Restoring your session' : 'Sign in to use Coding Assistant'}</h2>
    <p className="mt-2 max-w-md text-sm leading-6 text-slate-400">{loading ? 'Your workspace is being prepared.' : 'Continue as a guest or sign in to get authenticated access to coding help.'}</p>
    {!loading && <button type="button" className={`${buttonClass} mt-5`} onClick={() => onNavigate?.('Account')}>Continue to account</button>}
  </section>
}

export default function CodingAssistantPage({ onNavigate }) {
  const auth = useAuth()
  const [preferences] = useSettingsPreferences()
  const [mode, setMode] = useState('generate_code')
  const [language, setLanguage] = useState('python')
  const [code, setCode] = useState('')
  const [instruction, setInstruction] = useState('')
  const [processing, setProcessing] = useState(false)
  const [response, setResponse] = useState('')
  const [error, setError] = useState('')
  const [remaining, setRemaining] = useState(null)
  const [quotaLimit, setQuotaLimit] = useState(10)
  const [quotaLoadError, setQuotaLoadError] = useState(false)
  const [quotaExhausted, setQuotaExhausted] = useState(false)
  const [modelState, setModelState] = useState({ userId: null, loading: true, registry: null, error: '' })
  const requestController = useRef(null)

  useEffect(() => () => requestController.current?.abort(), [])

  useEffect(() => {
    if (auth.isLoading || !auth.userId) return undefined
    const controller = new AbortController()
    setModelState({ userId: auth.userId, loading: true, registry: null, error: '' })
    fetchChatModelRegistry({ signal: controller.signal }).then((registry) => {
      if (!controller.signal.aborted) setModelState({ userId: auth.userId, loading: false, registry, error: '' })
    }).catch(() => {
      if (!controller.signal.aborted) setModelState({ userId: auth.userId, loading: false, registry: null, error: 'Configured chat models could not be loaded.' })
    })
    return () => controller.abort()
  }, [auth.isLoading, auth.userId])

  useEffect(() => {
    if (auth.isLoading || !auth.isAuthenticated || !auth.isAnonymous) {
      setRemaining(null)
      setQuotaExhausted(false)
      return undefined
    }
    let current = true
    const controller = new AbortController()
    setQuotaLoadError(false)
    fetchChatQuota({ signal: controller.signal }).then((quota) => {
      if (!current) return
      setRemaining(quota.isGuestLimited ? quota.remaining : null)
      if (quota.isGuestLimited) setQuotaLimit(quota.limit)
      setQuotaLoadError(false)
      setQuotaExhausted(quota.isGuestLimited && quota.remaining === 0 && quota.used >= quota.limit)
    }).catch(() => { if (current && !controller.signal.aborted) setQuotaLoadError(true) })
    return () => { current = false; controller.abort() }
  }, [auth.isLoading, auth.isAuthenticated, auth.isAnonymous, auth.userId])

  if (auth.isLoading || !auth.isAuthenticated || !auth.userId) return <AccessGate loading={auth.isLoading} onNavigate={onNavigate} />
  if (quotaExhausted) return <GuestChatQuotaGate limit={quotaLimit} onNavigate={onNavigate} />

  const modelRegistry = modelState.userId === auth.userId ? modelState.registry : null
  const modelResolution = resolveSelectedChatModel(modelRegistry, preferences.general.chatModelId)
  const activeModel = modelResolution.model
  const validation = validateCodingAssistantInput({ mode, language, code, instruction })
  const modeInfo = CODING_MODES.find((item) => item.id === mode)

  const clearForm = () => { setCode(''); setInstruction(''); setLanguage('python'); setResponse(''); setError(''); setMode('generate_code') }
  const submit = async (event) => {
    event.preventDefault()
    if (processing) return
    const check = validateCodingAssistantInput({ mode, language, code, instruction })
    if (!check.valid) { setError(check.error); return }
    if (modelState.loading || !activeModel) { setError(modelState.error || 'No configured chat model is available. Check Models or server configuration.'); return }
    setProcessing(true); setError(''); setResponse('')
    const controller = new AbortController()
    requestController.current = controller
    try {
      const result = await sendCodingAssistantRequest(check.value, { modelId: activeModel.selectionId, signal: controller.signal })
      setResponse(result.response)
      if (Number.isInteger(result.guestMessagesRemaining)) {
        setRemaining(result.guestMessagesRemaining)
        if (result.guestMessagesRemaining === 0) setQuotaExhausted(true)
      }
    } catch (caught) {
      if (caught instanceof GuestChatQuotaError && caught.code === 'guest_chat_quota_exhausted') {
        setQuotaExhausted(true)
        if (caught.limit) setQuotaLimit(caught.limit)
        setRemaining(0)
      } else setError(caught.message || 'The Coding Assistant could not complete this request.')
    } finally {
      if (requestController.current === controller) requestController.current = null
      setProcessing(false)
    }
  }

  return <div className="mx-auto max-w-6xl space-y-6 pb-4">
    <header className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
      <div><div className="mb-2 flex items-center gap-2 text-[10px] font-semibold uppercase tracking-[0.2em] text-nexus-cyan"><Code2 size={14} /> Build with context</div><h2 className="text-2xl font-semibold tracking-tight text-white sm:text-3xl">Coding Assistant</h2><p className="mt-2 max-w-2xl text-sm leading-6 text-slate-400">Generate, explain, debug, or refactor code with the model configured for your NEXUS workspace.</p></div>
      <div className="rounded-xl border border-nexus-subtle bg-white/[0.025] px-3 py-2 text-xs text-slate-400"><span className="text-slate-500">Active model: </span>{modelState.loading ? 'Loading…' : activeModel?.displayName ?? 'Unavailable'}</div>
    </header>

    {auth.isAnonymous && <div role="status" className="rounded-xl border border-nexus-cyan/15 bg-nexus-cyan/[0.04] px-4 py-3 text-xs text-cyan-100">Guest AI responses remaining: {remaining === null ? (quotaLoadError ? 'unavailable' : 'loading') : remaining}</div>}

    <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(320px,0.9fr)]">
      <form onSubmit={submit} className="space-y-5 rounded-2xl border border-nexus-subtle bg-nexus-panel/80 p-4 shadow-glass backdrop-blur-xl sm:p-6">
        <fieldset disabled={processing}>
          <legend className="mb-3 text-sm font-medium text-slate-200">Choose a task</legend>
          <div className="grid grid-cols-2 gap-2">
            {CODING_MODES.map((item) => <button key={item.id} type="button" aria-pressed={mode === item.id} onClick={() => { setMode(item.id); setError('') }} className={`min-h-16 rounded-xl border px-3 py-2 text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nexus-cyan/60 ${mode === item.id ? 'border-nexus-cyan/30 bg-nexus-cyan/[0.08]' : 'border-nexus-subtle bg-white/[0.02] hover:bg-white/[0.05]'}`}><span className="block text-xs font-medium text-slate-100">{item.label}</span><span className="mt-1 block text-[10px] leading-4 text-slate-500">{item.description}</span></button>)}
          </div>
        </fieldset>

        <label className="block space-y-2 text-xs font-medium text-slate-300">Programming language
          <select className={inputClass} value={language} onChange={(event) => setLanguage(event.target.value)} disabled={processing}>
            {CODING_LANGUAGES.map((item) => <option key={item} value={item}>{item}</option>)}
          </select>
        </label>

        <label className="block space-y-2 text-xs font-medium text-slate-300">Code input <span className="font-normal text-slate-600">{mode === 'generate_code' ? '(optional starting code)' : ''}</span>
          <textarea className={`${inputClass} min-h-64 resize-y font-mono text-xs leading-5`} value={code} onChange={(event) => setCode(event.target.value)} disabled={processing} maxLength={24_000} spellCheck="false" placeholder={mode === 'generate_code' ? 'Optional: add existing code or a starter template…' : 'Paste the code you want NEXUS to analyze…'} aria-label="Code input" />
          <span className="block text-right text-[10px] text-slate-600">{code.length.toLocaleString()} / 24,000</span>
        </label>

        <label className="block space-y-2 text-xs font-medium text-slate-300">{mode === 'debug_code' ? 'Error or unexpected behavior' : mode === 'generate_code' ? 'Requirements' : 'What should NEXUS focus on?'}
          <textarea className={`${inputClass} min-h-24 resize-y`} value={instruction} onChange={(event) => setInstruction(event.target.value)} disabled={processing} maxLength={8_000} placeholder={mode === 'generate_code' ? 'Describe the code you need…' : mode === 'debug_code' ? 'Paste the error and describe what you expected…' : 'Optional guidance…'} />
        </label>

        {error && <p role="alert" className="rounded-lg border border-rose-300/15 bg-rose-400/[0.05] px-3 py-2 text-xs leading-5 text-rose-200">{error}</p>}
        {!validation.valid && !error && <p className="text-[11px] text-slate-500">{validation.error}</p>}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-nexus-subtle pt-4">
          <button type="button" className={buttonClass} onClick={clearForm} disabled={processing}><RotateCcw size={15} />Clear</button>
          <button type="submit" className="inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-gradient-to-r nexus-primary-button from-nexus-purple to-indigo-500 px-5 text-sm font-medium text-white shadow-[0_4px_20px_rgba(99,102,241,.2)] transition hover:brightness-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nexus-cyan/60 disabled:cursor-not-allowed disabled:opacity-50" disabled={processing || modelState.loading || !activeModel}>
            {processing ? <><LoaderCircle size={16} className="animate-spin" />Working…</> : <><Sparkles size={16} />{modeInfo?.label}</>}
          </button>
        </div>
      </form>

      <section aria-label="Coding Assistant response" className="min-h-[360px] rounded-2xl border border-nexus-subtle bg-nexus-panel/75 p-4 shadow-glass sm:p-6">
        <div className="mb-4 flex items-center justify-between border-b border-nexus-subtle pb-4"><div><h3 className="text-sm font-medium text-slate-100">Response</h3><p className="mt-1 text-[10px] text-slate-500">AI-generated suggestions are not executed or tested here.</p></div></div>
        {processing ? <div role="status" className="flex min-h-60 flex-col items-center justify-center gap-3 text-sm text-slate-400"><LoaderCircle size={24} className="animate-spin text-nexus-cyan" />NEXUS is reviewing your request…</div>
          : response ? <div className="text-sm leading-6 text-slate-300"><ChatMarkdown content={response} codeActions /></div>
            : <div className="flex min-h-60 flex-col items-center justify-center text-center"><Code2 size={28} className="text-slate-700" aria-hidden="true" /><p className="mt-3 text-sm text-slate-400">Your {modeInfo?.label.toLowerCase()} response will appear here.</p><p className="mt-1 text-xs text-slate-600">Choose a task and describe what you need.</p></div>}
      </section>
    </div>
    <p className="text-center text-[10px] leading-5 text-slate-600">Submitted code and error details are sent to the configured NEXUS AI provider as text. NEXUS does not execute submitted code.</p>
  </div>
}
