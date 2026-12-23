import { useEffect, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { Check, ChevronDown, LoaderCircle, Sparkles, WandSparkles, X } from 'lucide-react'
import { createImageGenerationIdempotencyManager, generateImage } from '../../lib/api.js'
import { validateImagePrompt, validateNegativeImagePrompt } from '../../lib/imageGeneration.js'
import { useAuthenticatedImage } from '../../hooks/useAuthenticatedImage.js'
import { useModalFocus } from '../../hooks/useModalFocus.js'

export default function ImageVariationsDialog({
  sourceImage,
  status,
  variations,
  error,
  providerId = null,
  supportsNegativePrompt = true,
  onRetry,
  onClose,
  onGenerated,
}) {
  const [selectedId, setSelectedId] = useState(() => variations[0]?.variation_id ?? '')
  const [editedPrompt, setEditedPrompt] = useState(() => variations[0]?.prompt ?? '')
  const [negativePrompt, setNegativePrompt] = useState('')
  const [negativePromptOpen, setNegativePromptOpen] = useState(false)
  const [generating, setGenerating] = useState(false)
  const [generationError, setGenerationError] = useState('')
  const [generatedImage, setGeneratedImage] = useState(null)
  const [retryUntil, setRetryUntil] = useState(0)
  const [retryRemaining, setRetryRemaining] = useState(0)
  const generationInProgress = useRef(false)
  const generationIdempotency = useRef(null)
  if (!generationIdempotency.current) generationIdempotency.current = createImageGenerationIdempotencyManager()
  const dialogRef = useModalFocus({ onEscape: () => { if (!generating) onClose() } })
  const sourceImageContent = useAuthenticatedImage(sourceImage?.image_id, { enabled: Boolean(sourceImage?.image_id) })

  useEffect(() => {
    if (variations.length === 0) {
      setSelectedId('')
      setEditedPrompt('')
      return
    }
    if (!variations.some((item) => item.variation_id === selectedId)) {
      setSelectedId(variations[0].variation_id)
      setEditedPrompt(variations[0].prompt)
    }
  }, [variations, selectedId])

  useEffect(() => {
    if (!retryUntil) return undefined
    const updateRemaining = () => {
      const remaining = Math.max(0, Math.ceil((retryUntil - Date.now()) / 1000))
      setRetryRemaining(remaining)
      if (remaining === 0) setRetryUntil(0)
    }
    updateRemaining()
    const interval = window.setInterval(updateRemaining, 1000)
    return () => window.clearInterval(interval)
  }, [retryUntil])

  const chooseVariation = (variation) => {
    setSelectedId(variation.variation_id)
    setEditedPrompt(variation.prompt)
    setGenerationError('')
  }

  const selectedVariation = variations.find((item) => item.variation_id === selectedId) ?? variations[0]
  const currentPrompt = editedPrompt ?? selectedVariation?.prompt ?? ''
  const validation = validateImagePrompt(currentPrompt)
  const negativeValidation = validateNegativeImagePrompt(negativePrompt)
  const negativePromptUnsupported = Boolean(!supportsNegativePrompt && negativeValidation.value)

  const generateSelected = async () => {
    if (!selectedVariation || !validation.valid || !negativeValidation.valid || negativePromptUnsupported || generationInProgress.current || retryRemaining > 0) return
    generationInProgress.current = true
    const requestIdentity = JSON.stringify([
      sourceImage.image_id,
      selectedVariation.variation_id,
      selectedVariation.title,
      validation.value,
      negativeValidation.value,
      providerId,
    ])
    const idempotencyKey = generationIdempotency.current.keyFor(requestIdentity)
    setGenerating(true)
    setGenerationError('')
    try {
      const result = await generateImage(validation.value, {
        negativePrompt: negativeValidation.value,
        providerId,
        variation: {
          sourceImageId: sourceImage.image_id,
          variationId: selectedVariation.variation_id,
          title: selectedVariation.title,
        },
        idempotencyKey,
      })
      generationIdempotency.current.complete(idempotencyKey)
      setGeneratedImage({ ...result, prompt: validation.value })
      onGenerated(result, validation.value)
    } catch (requestError) {
      setGenerationError(requestError.message || 'NEXUS could not generate this variation. Please try again.')
      if (Number.isFinite(requestError.retryAfterSeconds)) {
        setRetryUntil(Date.now() + requestError.retryAfterSeconds * 1000)
        setRetryRemaining(requestError.retryAfterSeconds)
      } else {
        setRetryUntil(0)
        setRetryRemaining(0)
      }
    } finally {
      generationInProgress.current = false
      setGenerating(false)
    }
  }

  return <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="fixed inset-0 z-[110] flex items-center justify-center bg-nexus-background/90 p-3 backdrop-blur-md sm:p-6" onMouseDown={(event) => { if (event.target === event.currentTarget && !generating) onClose() }}>
    <motion.section ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby="image-variations-title" tabIndex={-1} initial={{ opacity: 0, y: 14, scale: 0.98 }} animate={{ opacity: 1, y: 0, scale: 1 }} className="flex max-h-full w-full max-w-5xl flex-col overflow-hidden rounded-2xl border border-nexus-border bg-nexus-panel shadow-[0_30px_100px_rgba(0,0,0,.55)]">
      <header className="flex items-start justify-between gap-4 border-b border-nexus-subtle p-4 sm:p-5">
        <div><p className="flex items-center gap-2 text-[9px] font-medium uppercase tracking-[0.17em] text-nexus-cyan/70"><Sparkles size={12} />Prompt exploration</p><h2 id="image-variations-title" className="mt-1 text-base font-semibold text-white">Create Variations</h2><p className="mt-1 text-[10px] text-slate-500">Three alternative prompts inspired by the saved image’s original prompt.</p></div>
        <button type="button" onClick={onClose} disabled={generating} aria-label="Close variations" className="grid min-h-10 min-w-10 shrink-0 place-items-center rounded-lg border border-nexus-subtle text-slate-300 hover:bg-white/[0.06] disabled:opacity-50"><X size={16} /></button>
      </header>

      <div className="min-h-0 overflow-y-auto p-4 sm:p-5">
        <div className="grid gap-4 lg:grid-cols-[minmax(0,0.72fr)_minmax(0,1.28fr)]">
          <aside className="rounded-xl border border-nexus-subtle bg-black/15 p-3 sm:p-4">
            {sourceImageContent.url
              ? <img src={sourceImageContent.url} alt="Selected saved image for visual reference" className="aspect-square w-full rounded-lg bg-nexus-background object-contain" />
              : sourceImageContent.status === 'error'
                ? <div className="grid aspect-square place-items-center rounded-lg bg-nexus-background p-3 text-center"><p role="alert" className="text-[10px] text-rose-200">{sourceImageContent.error}</p><button type="button" onClick={sourceImageContent.retry} className="mt-2 min-h-9 rounded-lg border border-nexus-border px-3 text-[9px] text-slate-200">Retry image</button></div>
                : <div role="status" className="grid aspect-square place-items-center gap-2 rounded-lg bg-nexus-background text-[10px] text-slate-500"><LoaderCircle size={17} className="animate-spin" />Loading saved image...</div>}
            <p className="mt-3 text-[9px] font-medium uppercase tracking-[0.14em] text-slate-500">Original prompt</p>
            <p className="mt-1 max-h-28 overflow-auto whitespace-pre-wrap break-words text-[11px] leading-5 text-slate-300">{sourceImage.prompt}</p>
            <p className="mt-3 text-[9px] leading-4 text-slate-600">Prompt-based variations use the original text only. The saved image is not sent to Gemini or the image generator.</p>
          </aside>

          <div className="min-w-0">
            {status === 'loading' && <div role="status" aria-live="polite" className="flex min-h-48 items-center justify-center gap-2 rounded-xl border border-nexus-subtle bg-white/[0.015] text-xs text-slate-400"><LoaderCircle size={16} className="animate-spin" />Creating three prompt directions...</div>}
            {status === 'error' && <div className="flex min-h-48 flex-col items-center justify-center rounded-xl border border-rose-400/15 bg-rose-400/[0.04] p-5 text-center"><p role="alert" className="text-xs leading-5 text-rose-200">{error}</p><button type="button" onClick={onRetry} className="mt-4 min-h-10 rounded-lg border border-nexus-border px-4 text-[10px] text-slate-200">Try again</button></div>}
            {status === 'ready' && <>
              <div className="grid gap-2 sm:grid-cols-3">
                {variations.map((variation, index) => <button key={variation.variation_id} type="button" onClick={() => chooseVariation(variation)} aria-pressed={selectedId === variation.variation_id} className={`min-h-24 rounded-xl border p-3 text-left transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-nexus-cyan ${selectedId === variation.variation_id ? 'border-nexus-cyan/35 bg-nexus-cyan/[0.08]' : 'border-nexus-subtle bg-white/[0.02] hover:bg-white/[0.05]'}`}>
                  <span className="flex items-center justify-between gap-2"><span className="text-[9px] font-medium uppercase tracking-[0.12em] text-slate-500">Direction {index + 1}</span>{selectedId === variation.variation_id && <Check size={13} className="text-nexus-cyan" />}</span>
                  <span className="mt-2 block text-[11px] font-medium leading-4 text-slate-200">{variation.title}</span>
                  <span className="mt-1 line-clamp-3 block text-[9px] leading-4 text-slate-500">{variation.prompt}</span>
                </button>)}
              </div>

              {selectedVariation && <div className="mt-4">
                <label htmlFor="selected-variation-prompt" className="mb-2 block text-[9px] font-medium uppercase tracking-[0.15em] text-slate-500">Selected prompt · editable</label>
                <textarea id="selected-variation-prompt" value={currentPrompt} maxLength={2000} rows={6} disabled={generating} onChange={(event) => { setEditedPrompt(event.target.value); setGenerationError('') }} className="min-h-36 w-full resize-y rounded-xl border border-nexus-subtle bg-nexus-input/75 p-3 text-[11px] leading-5 text-slate-200 outline-none focus:border-nexus-cyan/35 focus:ring-2 focus:ring-nexus-cyan/10 disabled:opacity-60" />
                <div className="mt-2 flex items-start justify-between gap-3"><p className="text-[9px] text-slate-600">Only this selected prompt will be generated.</p><span className="shrink-0 text-[9px] text-slate-600">{currentPrompt.length}/2000</span></div>
                {!validation.valid && currentPrompt.length > 0 && <p className="mt-2 text-[10px] text-rose-300">{validation.error}</p>}
                <div className="mt-4">
                  <button
                    type="button"
                    aria-expanded={negativePromptOpen}
                    aria-controls="variation-negative-prompt-panel"
                    onClick={() => setNegativePromptOpen((open) => !open)}
                    disabled={generating}
                    className="inline-flex min-h-9 items-center gap-2 rounded-lg border border-nexus-subtle bg-white/[0.025] px-3 text-[9px] font-medium text-slate-400 transition hover:bg-white/[0.05] hover:text-slate-200 disabled:opacity-50"
                  >
                    <ChevronDown size={12} className={`transition-transform ${negativePromptOpen ? 'rotate-180' : ''}`} />
                    Negative prompt (optional)
                  </button>
                  {negativePromptOpen && <div id="variation-negative-prompt-panel" className="mt-3">
                    <label htmlFor="variation-negative-prompt" className="mb-2 block text-[9px] font-medium uppercase tracking-[0.15em] text-slate-500">What should be avoided?</label>
                    <textarea
                      id="variation-negative-prompt"
                      value={negativePrompt}
                      maxLength={2000}
                      rows={3}
                      disabled={generating}
                      onChange={(event) => setNegativePrompt(event.target.value)}
                      placeholder="For example: blurry, watermark, unwanted text"
                      className="min-h-20 w-full resize-y rounded-xl border border-nexus-subtle bg-nexus-input/75 p-3 text-[10px] leading-5 text-slate-200 outline-none focus:border-nexus-cyan/35 focus:ring-2 focus:ring-nexus-cyan/10 disabled:opacity-60"
                    />
                    <div className="mt-1 flex justify-between gap-3"><p className="text-[9px] leading-4 text-slate-600">Optional instructions for elements or qualities to avoid.</p><span className={`shrink-0 text-[9px] ${negativeValidation.valid ? 'text-slate-600' : 'text-rose-300'}`}>{negativePrompt.length}/2000</span></div>
                    {!negativeValidation.valid && <p role="alert" className="mt-2 text-[10px] text-rose-300">{negativeValidation.error}</p>}
                  </div>}
                  {negativePromptUnsupported && <p role="alert" className="mt-2 text-[10px] leading-4 text-amber-200">The selected provider does not accept a separate negative prompt. Clear it or choose a provider that supports negative prompts.</p>}
                </div>
                {generationError && <p role="alert" className="mt-3 rounded-lg border border-rose-400/15 bg-rose-400/[0.06] px-3 py-2.5 text-[10px] leading-4 text-rose-200">{generationError}</p>}
                {retryRemaining > 0 && <p role="status" aria-live="polite" className="mt-2 text-center text-[10px] text-amber-200/80">You can try again in {retryRemaining} {retryRemaining === 1 ? 'second' : 'seconds'}.</p>}
                <button type="button" onClick={generateSelected} disabled={!validation.valid || !negativeValidation.valid || negativePromptUnsupported || generating || retryRemaining > 0} className="mt-4 flex min-h-11 w-full items-center justify-center gap-2 rounded-xl border border-nexus-cyan/20 bg-gradient-to-r nexus-primary-button from-nexus-purple/80 via-indigo-500/80 to-cyan-500/75 px-4 text-xs font-medium text-white transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-45">
                  {generating ? <><LoaderCircle size={15} className="animate-spin" />Generating selected variation...</> : <><WandSparkles size={15} />Generate This Variation</>}
                </button>
              </div>}
            </>}
          </div>
        </div>

        <AnimatePresence>
          {generatedImage && <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} className="mt-5 rounded-xl border border-emerald-400/15 bg-emerald-400/[0.035] p-3 sm:p-4">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2"><div><p className="text-xs font-medium text-emerald-200">Variation saved to Image History</p><p className="mt-1 text-[9px] text-slate-500">Linked to the selected source image.</p></div><button type="button" onClick={onClose} className="min-h-9 rounded-lg border border-nexus-subtle px-3 text-[9px] text-slate-300">Return to Image Studio</button></div>
            {generatedImage.fallback_used && <p role="status" className="mb-3 rounded-lg border border-amber-300/15 bg-amber-300/[0.05] px-3 py-2 text-[10px] leading-5 text-amber-100">Cloudflare could not complete this variation because of a daily allocation, rate limit, or temporary capacity issue. OVHcloud SDXL generated it instead.</p>}
            <img src={generatedImage.image_data_url} alt={`Generated variation: ${generatedImage.prompt}`} className="mx-auto max-h-[50vh] max-w-full rounded-lg object-contain" />
            <p className="mt-3 whitespace-pre-wrap break-words text-[10px] leading-5 text-slate-400">{generatedImage.prompt}</p>
          </motion.div>}
        </AnimatePresence>
      </div>
    </motion.section>
  </motion.div>
}
