import { useEffect, useRef, useState } from 'react'
import { Download, FileText, LoaderCircle, Presentation, Sparkles, Trash2, Upload } from 'lucide-react'
import GuestChatQuotaGate from '../components/chat/GuestChatQuotaGate.jsx'
import { useAuth } from '../context/AuthContext.js'
import useSettingsPreferences from '../hooks/useSettingsPreferences.js'
import { fetchChatModelRegistry, fetchChatQuota, generatePresentation, GuestChatQuotaError, uploadPdf } from '../lib/api.js'
import { resolveSelectedChatModel } from '../lib/chatModelSelection.js'
import { downloadPresentationFile, validatePresentationInput } from '../lib/presentationGenerator.js'

const inputClass = 'nexus-control w-full rounded-xl border border-nexus-subtle bg-nexus-input/80 px-4 py-3 text-sm text-slate-100 outline-none transition placeholder:text-slate-600 focus:border-nexus-cyan/40 focus:ring-2 focus:ring-nexus-cyan/10 disabled:opacity-60'
const buttonClass = 'inline-flex min-h-11 items-center justify-center gap-2 rounded-xl border border-nexus-subtle px-4 text-sm text-slate-200 transition hover:border-nexus-border hover:bg-white/[0.05] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nexus-cyan/60 disabled:cursor-not-allowed disabled:opacity-50'

function PresentationAccessGate({ loading, onNavigate }) {
  return <section role={loading ? 'status' : undefined} className="mx-auto flex min-h-[360px] max-w-2xl flex-col items-center justify-center rounded-2xl border border-nexus-subtle bg-nexus-panel/75 p-8 text-center shadow-glass">
    <Presentation className="mb-4 text-nexus-cyan" size={30} aria-hidden="true" />
    <h2 className="text-xl font-semibold text-white">{loading ? 'Restoring your session' : 'Sign in to create a presentation'}</h2>
    <p className="mt-2 max-w-md text-sm leading-6 text-slate-400">{loading ? 'Your workspace is being prepared.' : 'Continue as a guest or sign in to generate a PowerPoint presentation.'}</p>
    {!loading && <button type="button" className={`${buttonClass} mt-5`} onClick={() => onNavigate?.('Account')}>Continue to account</button>}
  </section>
}

function PresentationPreview({ presentation, onDownload }) {
  return <section aria-label="Presentation preview" className="space-y-4">
    <header className="flex flex-col gap-3 rounded-2xl border border-nexus-cyan/15 bg-nexus-panel/80 p-4 shadow-glass sm:flex-row sm:items-center sm:justify-between sm:p-6">
      <div className="min-w-0"><div className="mb-2 flex items-center gap-2 text-[10px] font-semibold uppercase tracking-[0.2em] text-nexus-cyan"><Presentation size={14} /> PowerPoint ready</div><h3 className="break-words text-xl font-semibold text-white">{presentation.title}</h3>{presentation.subtitle && <p className="mt-1 text-sm text-slate-400">{presentation.subtitle}</p>}</div>
      <button type="button" onClick={onDownload} className="inline-flex min-h-11 shrink-0 items-center justify-center gap-2 rounded-xl bg-gradient-to-r nexus-primary-button from-slate-200 to-slate-200 px-4 text-sm font-medium text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nexus-cyan/60"><Download size={16} />Download .pptx</button>
    </header>
    <div className="grid gap-3 lg:grid-cols-2">
      {presentation.slides.map((slide, index) => <article key={`${index}-${slide.title}`} className="min-w-0 rounded-2xl border border-nexus-subtle bg-nexus-panel/75 p-4 shadow-glass sm:p-5">
        <div className="mb-3 flex items-start gap-3"><span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg border border-nexus-cyan/15 bg-nexus-cyan/[0.05] text-xs font-semibold text-nexus-cyan">{String(index + 1).padStart(2, '0')}</span><h4 className="break-words pt-1 text-sm font-semibold text-slate-100">{slide.title}</h4></div>
        <ul className="space-y-2 pl-5 text-sm leading-6 text-slate-300">{slide.bullets.map((bullet, bulletIndex) => <li key={bulletIndex} className="list-disc break-words marker:text-nexus-cyan/70">{bullet}</li>)}</ul>
        {slide.speaker_notes && <details className="mt-4 border-t border-nexus-subtle pt-3"><summary className="cursor-pointer text-xs font-medium text-slate-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nexus-cyan/60">Speaker notes</summary><p className="mt-2 whitespace-pre-wrap text-xs leading-5 text-slate-500">{slide.speaker_notes}</p></details>}
      </article>)}
    </div>
  </section>
}

export default function PresentationGeneratorPage({ onNavigate }) {
  const auth = useAuth()
  const [preferences] = useSettingsPreferences()
  const [inputMode, setInputMode] = useState('topic')
  const [topic, setTopic] = useState('')
  const [file, setFile] = useState(null)
  const [slideCount, setSlideCount] = useState(8)
  const [phase, setPhase] = useState('idle')
  const [uploadProgress, setUploadProgress] = useState(0)
  const [error, setError] = useState('')
  const [presentation, setPresentation] = useState(null)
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
      setQuotaExhausted(quota.isGuestLimited && quota.remaining === 0 && quota.used >= quota.limit)
    }).catch(() => { if (current && !controller.signal.aborted) setQuotaLoadError(true) })
    return () => { current = false; controller.abort() }
  }, [auth.isLoading, auth.isAuthenticated, auth.isAnonymous, auth.userId])

  if (auth.isLoading || !auth.isAuthenticated || !auth.userId) return <PresentationAccessGate loading={auth.isLoading} onNavigate={onNavigate} />
  if (quotaExhausted) return <GuestChatQuotaGate limit={quotaLimit} onNavigate={onNavigate} />

  const modelRegistry = modelState.userId === auth.userId ? modelState.registry : null
  const modelResolution = resolveSelectedChatModel(modelRegistry, preferences.general.chatModelId)
  const activeModel = modelResolution.model
  const modelProblem = modelState.error || (modelResolution.unavailable
    ? 'Your saved model is not configured. Select an available model in the AI Assistant.'
    : modelState.loading ? '' : !activeModel ? 'No configured chat model is available.' : '')
  const validation = validatePresentationInput({ topic: inputMode === 'topic' ? topic : '', sourceText: inputMode === 'pdf' && file ? 'pending-pdf-text' : '', slideCount })

  const clear = () => {
    requestController.current?.abort()
    requestController.current = null
    setTopic('')
    setFile(null)
    setSlideCount(8)
    setPhase('idle')
    setUploadProgress(0)
    setPresentation(null)
    setError('')
  }

  const submit = async (event) => {
    event.preventDefault()
    if (phase !== 'idle' && phase !== 'error') return
    if (inputMode === 'topic' && !validation.valid) { setError(validation.error); return }
    if (inputMode === 'pdf' && !file) { setError('Choose a PDF file to continue.'); return }
    if (inputMode === 'pdf' && file && (file.type !== 'application/pdf' || file.size > 10 * 1024 * 1024)) {
      setError('Choose a PDF file no larger than 10 MB.')
      return
    }
    if (modelState.loading || !activeModel) {
      setError(modelState.error || (modelResolution.unavailable ? 'Your saved chat model is unavailable. Choose a configured model in the AI Assistant.' : 'No configured chat model is available.'))
      return
    }
    const controller = new AbortController()
    requestController.current = controller
    setPhase(inputMode === 'pdf' ? 'extracting' : 'generating')
    setUploadProgress(0)
    setError('')
    setPresentation(null)
    try {
      let sourceText = ''
      if (inputMode === 'pdf') {
        const extracted = await uploadPdf(file, { signal: controller.signal, onProgress: setUploadProgress })
        sourceText = extracted.extracted_text
        if (!sourceText.trim()) throw new Error('No readable text was found in this PDF. Try a text-based or OCR-readable document.')
        if (sourceText.length > 60_000) throw new Error('This PDF contains too much extracted text for one presentation. Choose a shorter document.')
        setPhase('generating')
      }
      const result = await generatePresentation({
        topic: inputMode === 'topic' ? topic : '',
        sourceText,
        slideCount,
      }, { modelId: activeModel.selectionId, signal: controller.signal })
      if (controller.signal.aborted) return
      setPresentation(result)
      if (Number.isInteger(result.guestMessagesRemaining)) {
        setRemaining(result.guestMessagesRemaining)
        if (result.guestMessagesRemaining === 0) setQuotaExhausted(true)
      }
      setPhase('idle')
    } catch (caught) {
      if (controller.signal.aborted) return
      if (caught instanceof GuestChatQuotaError && caught.code === 'guest_chat_quota_exhausted') {
        setQuotaExhausted(true)
        setRemaining(0)
        if (caught.limit) setQuotaLimit(caught.limit)
      } else {
        setError(caught.message || 'NEXUS could not generate the presentation.')
        setPhase('error')
      }
    } finally {
      if (requestController.current === controller) requestController.current = null
      if (!controller.signal.aborted) setPhase((current) => current === 'extracting' || current === 'generating' ? 'idle' : current)
    }
  }

  const download = () => {
    try { downloadPresentationFile(presentation.pptx, presentation.title) } catch (caught) { setError(caught.message) }
  }

  const busy = phase === 'extracting' || phase === 'generating'
  return <div className="mx-auto max-w-6xl space-y-6 pb-4">
    <header className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
      <div><div className="mb-2 flex items-center gap-2 text-[10px] font-semibold uppercase tracking-[0.2em] text-nexus-cyan"><Presentation size={14} /> Ideas into slides</div><h2 className="text-2xl font-semibold tracking-tight text-white sm:text-3xl">Presentation Generator</h2><p className="mt-2 max-w-2xl text-sm leading-6 text-slate-400">Turn a topic or PDF into a structured, editable PowerPoint with slide-by-slide speaker notes.</p></div>
      <div className="rounded-xl border border-nexus-subtle bg-white/[0.025] px-3 py-2 text-xs text-slate-400"><span className="text-slate-500">Active model: </span>{modelState.loading ? 'Loading…' : activeModel?.displayName ?? 'Unavailable'}</div>
    </header>

    {modelProblem && <div role="alert" className="flex flex-col gap-3 rounded-xl border border-amber-300/15 bg-amber-400/[0.04] px-4 py-3 text-xs text-amber-100 sm:flex-row sm:items-center sm:justify-between"><span>{modelProblem}</span>{onNavigate && <button type="button" className={`${buttonClass} min-h-9 px-3 text-xs`} onClick={() => onNavigate('AI Assistant')}>Open AI Assistant</button>}</div>}

    {auth.isAnonymous && <div role="status" className="rounded-xl border border-nexus-cyan/15 bg-nexus-cyan/[0.04] px-4 py-3 text-xs text-cyan-100">Guest AI responses remaining: {remaining === null ? quotaLoadError ? 'unavailable' : 'loading' : remaining}</div>}
    <form onSubmit={submit} className="rounded-2xl border border-nexus-subtle bg-nexus-panel/80 p-4 shadow-glass backdrop-blur-xl sm:p-6">
      <fieldset disabled={busy}>
        <legend className="mb-3 text-xs font-medium text-slate-300">Presentation source</legend>
        <div className="grid gap-2 sm:grid-cols-2">
          <button type="button" aria-pressed={inputMode === 'topic'} onClick={() => { setInputMode('topic'); setError('') }} className={`min-h-12 rounded-xl border px-4 text-left text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nexus-cyan/60 ${inputMode === 'topic' ? 'border-nexus-cyan/25 bg-nexus-cyan/[0.07] text-white' : 'border-nexus-subtle text-slate-400'}`}>Start with a topic</button>
          <button type="button" aria-pressed={inputMode === 'pdf'} onClick={() => { setInputMode('pdf'); setError('') }} className={`min-h-12 rounded-xl border px-4 text-left text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nexus-cyan/60 ${inputMode === 'pdf' ? 'border-nexus-cyan/25 bg-nexus-cyan/[0.07] text-white' : 'border-nexus-subtle text-slate-400'}`}>Use a PDF</button>
        </div>
      </fieldset>
      {inputMode === 'topic' ? <label className="mt-5 block space-y-2 text-xs font-medium text-slate-300">Topic or presentation brief
        <textarea className={`${inputClass} min-h-28 resize-y`} value={topic} onChange={(event) => setTopic(event.target.value)} disabled={busy} maxLength={2_000} placeholder="For example: A practical introduction to renewable energy for high school students" />
        <span className="block text-right text-[10px] text-slate-600">{topic.length.toLocaleString()} / 2,000</span>
      </label> : <div className="mt-5 rounded-xl border border-dashed border-nexus-border p-4">
        <label htmlFor="presentation-pdf" className="flex cursor-pointer flex-col items-center gap-2 rounded-lg px-4 py-6 text-center focus-within:outline-none focus-within:ring-2 focus-within:ring-nexus-cyan/60"><Upload size={22} className="text-nexus-cyan" aria-hidden="true" /><span className="text-sm text-slate-200">{file?.name || 'Choose a PDF to extract'}</span><span className="text-xs text-slate-500">PDF files up to 10 MB. Existing text extraction and OCR will be used.</span></label>
        <input id="presentation-pdf" className="sr-only" type="file" accept="application/pdf,.pdf" disabled={busy} onChange={(event) => { setFile(event.target.files?.[0] || null); setError('') }} />
        {phase === 'extracting' && <div className="mt-2" role="status"><p className="text-xs text-slate-400">Extracting PDF text… {uploadProgress}%</p><progress className="mt-2 h-2 w-full accent-emerald-400" max="100" value={uploadProgress} aria-label="PDF upload progress" /></div>}
      </div>}

      <label className="mt-5 block max-w-xs space-y-2 text-xs font-medium text-slate-300">Number of slides
        <select className={inputClass} value={slideCount} onChange={(event) => setSlideCount(Number(event.target.value))} disabled={busy}>{Array.from({ length: 18 }, (_, index) => index + 3).map((count) => <option key={count} value={count}>{count} slides</option>)}</select>
      </label>
      {error && <p role="alert" className="mt-4 rounded-lg border border-rose-300/15 bg-rose-400/[0.05] px-3 py-2 text-xs leading-5 text-rose-200">{error}</p>}
      <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-nexus-subtle pt-4">
        <button type="button" className={buttonClass} onClick={clear} disabled={busy}><Trash2 size={15} />Clear</button>
        <button type="submit" className="inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-gradient-to-r nexus-primary-button from-slate-200 to-slate-200 px-5 text-sm font-medium text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nexus-cyan/60 disabled:cursor-not-allowed disabled:opacity-50" disabled={busy || quotaExhausted || modelState.loading || !activeModel || (inputMode === 'topic' ? !topic.trim() : !file)}>
          {busy ? <><LoaderCircle size={16} className="animate-spin" />{phase === 'extracting' ? 'Reading PDF…' : 'Building slides…'}</> : <><Sparkles size={16} />Generate presentation</>}
        </button>
      </div>
    </form>

    {busy && <div role="status" className="flex items-center gap-3 rounded-xl border border-nexus-cyan/15 bg-nexus-cyan/[0.04] px-4 py-4 text-sm text-cyan-100"><LoaderCircle size={18} className="animate-spin" />{phase === 'extracting' ? 'Processing your PDF with the existing extraction pipeline…' : 'Generating and formatting the slide deck…'}</div>}
    {presentation && <PresentationPreview presentation={presentation} onDownload={download} />}
    {!presentation && !busy && <div className="rounded-2xl border border-dashed border-nexus-subtle px-6 py-10 text-center"><FileText size={24} className="mx-auto text-slate-700" aria-hidden="true" /><p className="mt-3 text-sm text-slate-400">Your slide preview will appear here.</p><p className="mt-1 text-xs text-slate-600">The generated PowerPoint includes editable text and speaker notes.</p></div>}
  </div>
}
