import { useCallback, useEffect, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { ChevronDown, Download, Image as ImageIcon, LoaderCircle, Sparkles, WandSparkles } from 'lucide-react'
import GlassCard from '../components/ui/GlassCard.jsx'
import ImageHistoryGallery from '../components/images/ImageHistoryGallery.jsx'
import ImageVariationsDialog from '../components/images/ImageVariationsDialog.jsx'
import { createImageGenerationIdempotencyManager, deleteImageHistoryEntry, enhanceImagePrompt, generateImage, generateImageVariations, getImageHistory, getImageProviderRegistry } from '../lib/api.js'
import { applyEnhancedPromptToImageStudioState, validateImagePrompt, validateNegativeImagePrompt } from '../lib/imageGeneration.js'
import PromptEnhanceControl from '../components/images/PromptEnhanceControl.jsx'

const promptExamples = [
  'A glass observatory above a quiet ocean at night, cinematic cyan and violet light',
  'A tiny botanical greenhouse inside a transparent glass cube, editorial photography',
  'A futuristic city at night, rain-soaked streets, luminous signs, wide cinematic view',
]

export default function ImageStudioPage({ studioState, onStudioStateChange }) {
  const [prompt, setPrompt] = useState('')
  const [negativePrompt, setNegativePrompt] = useState('')
  const [negativePromptOpen, setNegativePromptOpen] = useState(false)
  const [originalPrompt, setOriginalPrompt] = useState(null)
  const [enhancingPrompt, setEnhancingPrompt] = useState(false)
  const [enhancementFeedback, setEnhancementFeedback] = useState('')
  const [enhancementError, setEnhancementError] = useState('')
  const [history, setHistory] = useState([])
  const [historyTotal, setHistoryTotal] = useState(0)
  const [historyStatus, setHistoryStatus] = useState('loading')
  const [loadingMore, setLoadingMore] = useState(false)
  const [historyError, setHistoryError] = useState('')
  const [imageProviders, setImageProviders] = useState([])
  const [selectedProviderId, setSelectedProviderId] = useState(null)
  const [providerRegistryStatus, setProviderRegistryStatus] = useState('loading')
  const [providerRegistryError, setProviderRegistryError] = useState('')
  const [selectedHistoryItem, setSelectedHistoryItem] = useState(null)
  const [deletingImageId, setDeletingImageId] = useState(null)
  const [variationSource, setVariationSource] = useState(null)
  const [variationModalOpen, setVariationModalOpen] = useState(false)
  const [variationStatus, setVariationStatus] = useState('idle')
  const [variationPrompts, setVariationPrompts] = useState([])
  const [variationError, setVariationError] = useState('')
  const [retryRemaining, setRetryRemaining] = useState(0)
  const requestInProgress = useRef(false)
  const generationIdempotency = useRef(null)
  if (!generationIdempotency.current) generationIdempotency.current = createImageGenerationIdempotencyManager()
  const enhancementInProgress = useRef(false)
  const variationRequestInProgress = useRef(false)
  const retryUntil = useRef(0)
  const validation = validateImagePrompt(prompt)
  const negativeValidation = validateNegativeImagePrompt(negativePrompt)
  const selectedImageProvider = imageProviders.find((item) => item.providerId === selectedProviderId) ?? null
  const negativePromptUnsupported = Boolean(
    selectedImageProvider && !selectedImageProvider.supportsNegativePrompt && negativeValidation.value,
  )
  const isGenerating = studioState.status === 'generating'
  const image = studioState.result
  const isRateLimited = retryRemaining > 0

  const handleEnhancePrompt = async () => {
    if (!validation.valid || isGenerating || requestInProgress.current || enhancementInProgress.current) return
    enhancementInProgress.current = true
    setEnhancingPrompt(true)
    setEnhancementError('')
    setEnhancementFeedback('')
    try {
      const enhancedPrompt = await enhanceImagePrompt(validation.value, { negativePrompt })
      const nextPromptState = applyEnhancedPromptToImageStudioState(
        { prompt: validation.value, originalPrompt, negativePrompt },
        enhancedPrompt,
      )
      setOriginalPrompt(nextPromptState.originalPrompt)
      setPrompt(nextPromptState.prompt)
      setEnhancementFeedback('Prompt enhanced. Review or edit it before generating.')
    } catch (error) {
      setEnhancementError(error.message || 'NEXUS could not enhance this prompt. Please try again.')
    } finally {
      enhancementInProgress.current = false
      setEnhancingPrompt(false)
    }
  }

  const restoreOriginalPrompt = () => {
    if (originalPrompt === null) return
    setPrompt(originalPrompt)
    setOriginalPrompt(null)
    setEnhancementFeedback('Original prompt restored.')
    setEnhancementError('')
  }

  const refreshHistory = useCallback(async () => {
    setHistoryStatus('loading')
    setHistoryError('')
    try {
      const result = await getImageHistory()
      setHistory(result.items)
      setHistoryTotal(result.total)
      setHistoryStatus('ready')
    } catch (error) {
      setHistoryError(error.message || 'Image history could not be loaded. Please try again.')
      setHistoryStatus('error')
    }
  }, [])

  const loadMoreHistory = async () => {
    setLoadingMore(true)
    setHistoryError('')
    try {
      const result = await getImageHistory({ offset: history.length })
      setHistory((current) => [...current, ...result.items])
      setHistoryTotal(result.total)
    } catch (error) {
      setHistoryError(error.message || 'More image history could not be loaded.')
    } finally {
      setLoadingMore(false)
    }
  }

  useEffect(() => { refreshHistory() }, [refreshHistory])

  useEffect(() => {
    let active = true
    getImageProviderRegistry().then((registry) => {
      if (!active) return
      setImageProviders(registry.providers)
      setSelectedProviderId(registry.defaultProviderId)
      setProviderRegistryStatus('ready')
      setProviderRegistryError('')
    }).catch((error) => {
      if (!active) return
      setProviderRegistryStatus('error')
      setProviderRegistryError(error.message || 'Image provider options could not be loaded. The server default remains available.')
    })
    return () => { active = false }
  }, [])

  useEffect(() => {
    if (!retryUntil.current) return undefined
    const updateRemaining = () => {
      const remaining = Math.max(0, Math.ceil((retryUntil.current - Date.now()) / 1000))
      setRetryRemaining(remaining)
      if (remaining === 0) retryUntil.current = 0
    }
    updateRemaining()
    const interval = window.setInterval(updateRemaining, 1000)
    return () => window.clearInterval(interval)
  }, [studioState.error])

  const submit = async (event) => {
    event.preventDefault()
    if (!validation.valid || !negativeValidation.valid || negativePromptUnsupported || isGenerating || enhancingPrompt || enhancementInProgress.current || requestInProgress.current) return

    requestInProgress.current = true
    const requestIdentity = JSON.stringify([
      validation.value,
      negativeValidation.value,
      selectedProviderId,
    ])
    const idempotencyKey = generationIdempotency.current.keyFor(requestIdentity)
    onStudioStateChange({ status: 'generating', error: '' })
    try {
      const generated = await generateImage(validation.value, {
        negativePrompt: negativeValidation.value,
        providerId: selectedProviderId,
        idempotencyKey,
      })
      generationIdempotency.current.complete(idempotencyKey)
      onStudioStateChange({
        status: 'ready',
        error: '',
        result: { ...generated, prompt: validation.value },
      })
      await refreshHistory()
    } catch (error) {
      if (error.name !== 'AbortError') {
        onStudioStateChange({
          status: 'error',
          error: error.message || 'NEXUS could not generate this image. Please try again.',
        })
        if (Number.isFinite(error.retryAfterSeconds)) {
          retryUntil.current = Date.now() + error.retryAfterSeconds * 1000
          setRetryRemaining(error.retryAfterSeconds)
        } else {
          retryUntil.current = 0
          setRetryRemaining(0)
        }
      } else {
        onStudioStateChange({ status: image ? 'ready' : 'idle' })
      }
    } finally {
      requestInProgress.current = false
    }
  }

  const deleteHistoryItem = async (item) => {
    if (!window.confirm('Permanently delete this generated image?')) return
    setDeletingImageId(item.image_id)
    setHistoryError('')
    try {
      await deleteImageHistoryEntry(item.image_id)
      setHistory((current) => current.filter((entry) => entry.image_id !== item.image_id))
      setHistoryTotal((current) => Math.max(0, current - 1))
      if (selectedHistoryItem?.image_id === item.image_id) setSelectedHistoryItem(null)
    } catch (error) {
      setHistoryError(error.message || 'This image could not be deleted. Please try again.')
    } finally {
      setDeletingImageId(null)
    }
  }

  const loadPromptVariations = async (sourceImage) => {
    if (!sourceImage || variationRequestInProgress.current) return
    variationRequestInProgress.current = true
    setVariationSource(sourceImage)
    setVariationStatus('loading')
    setVariationPrompts([])
    setVariationError('')
    try {
      const results = await generateImageVariations(sourceImage.image_id)
      setVariationPrompts(results)
      setVariationStatus('ready')
    } catch (error) {
      setVariationError(error.message || 'NEXUS could not create prompt variations. Please try again.')
      setVariationStatus('error')
    } finally {
      variationRequestInProgress.current = false
    }
  }

  const openPromptVariations = (sourceImage) => {
    if (variationRequestInProgress.current) {
      setVariationModalOpen(true)
      return
    }
    setVariationModalOpen(true)
    void loadPromptVariations(sourceImage)
  }

  const retryPromptVariations = () => {
    if (variationSource) void loadPromptVariations(variationSource)
  }

  const handleVariationGenerated = (generated, selectedPrompt) => {
    onStudioStateChange({
      status: 'ready',
      error: '',
      result: { ...generated, prompt: selectedPrompt },
    })
    void refreshHistory()
  }

  return (
    <section className="mx-auto w-full max-w-6xl pb-10" aria-busy={isGenerating}>
      <motion.div initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} className="mb-6 flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="flex items-center gap-2 text-[10px] font-medium uppercase tracking-[0.2em] text-nexus-cyan/70"><WandSparkles size={13} /> Creative workspace</p>
          <h2 className="mt-2 text-2xl font-semibold tracking-tight text-white sm:text-3xl">Image Studio</h2>
          <p className="mt-2 max-w-xl text-xs leading-5 text-nexus-muted">Turn a clear description into a visual concept with NEXUS.</p>
        </div>
        <span className="inline-flex w-fit items-center gap-2 rounded-full border border-nexus-cyan/15 bg-nexus-cyan/[0.045] px-3 py-2 text-[10px] text-slate-400"><span className={`h-1.5 w-1.5 rounded-full ${providerRegistryStatus === 'ready' ? 'bg-slate-400' : 'bg-amber-300'}`} />{selectedImageProvider?.displayName ?? (providerRegistryStatus === 'loading' ? 'Loading image providers…' : 'Server-selected image provider')}</span>
      </motion.div>

      <div className="grid gap-4 xl:grid-cols-[minmax(0,0.85fr)_minmax(0,1.15fr)]">
        <GlassCard as="form" onSubmit={submit} className="p-4 sm:p-6">
          <div className="mb-5 flex items-center gap-3">
            <span className="grid h-10 w-10 place-items-center rounded-xl border border-nexus-purple/20 bg-nexus-purple/[0.1] text-nexus-cyan"><Sparkles size={18} /></span>
            <div><h3 className="text-sm font-medium text-slate-100">Describe your image</h3><p className="mt-1 text-[10px] text-slate-500">Be specific about subject, lighting and style.</p></div>
          </div>

          <div className="mb-5">
            <label htmlFor="image-provider" className="mb-2 block text-[10px] font-medium uppercase tracking-[0.15em] text-slate-500">Image provider</label>
            <select
              id="image-provider"
              value={selectedProviderId ?? ''}
              disabled={providerRegistryStatus !== 'ready' || isGenerating || enhancingPrompt}
              onChange={(event) => setSelectedProviderId(event.target.value)}
              className="min-h-11 w-full rounded-xl border border-nexus-subtle bg-nexus-input/75 px-3 text-xs text-slate-200 outline-none focus:border-nexus-cyan/35 focus:ring-2 focus:ring-nexus-cyan/10 disabled:opacity-60"
            >
              {providerRegistryStatus === 'loading' && <option value="">Loading configured providers…</option>}
              {imageProviders.map((provider) => <option key={provider.providerId} value={provider.providerId} disabled={!provider.configured}>
                {provider.displayName}{provider.configured ? '' : ' — not configured'}
              </option>)}
            </select>
            {providerRegistryStatus === 'ready' && selectedImageProvider && <p className="mt-2 text-[10px] leading-4 text-slate-500">
              Model: <span className="text-slate-400">{selectedImageProvider.modelId}</span>. Configuration means credentials are present; live availability is checked when generating.
              {!selectedImageProvider.supportsNegativePrompt && ' This model does not support a separate negative prompt.'}
            </p>}
            {providerRegistryStatus === 'error' && <p role="status" className="mt-2 text-[10px] leading-4 text-amber-200/80">{providerRegistryError} Requests will use the server default.</p>}
          </div>

          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <label htmlFor="image-prompt" className="text-[10px] font-medium uppercase tracking-[0.15em] text-slate-500">Image prompt</label>
            <PromptEnhanceControl
              isEnhancing={enhancingPrompt}
              disabled={!validation.valid || isGenerating}
              canRestore={originalPrompt !== null}
              feedback={enhancementFeedback}
              error={enhancementError}
              onEnhance={handleEnhancePrompt}
              onRestore={restoreOriginalPrompt}
            />
          </div>
          <textarea
            id="image-prompt"
            value={prompt}
            disabled={isGenerating || enhancingPrompt}
            onChange={(event) => {
              setPrompt(event.target.value)
              setEnhancementError('')
              setEnhancementFeedback('')
            }}
            placeholder="A futuristic city at night, reflected in a rain-slick street, cinematic cyan and violet lighting..."
            rows={7}
            maxLength={2000}
            aria-describedby="image-prompt-help image-prompt-count"
            className="min-h-40 w-full resize-y rounded-xl border border-nexus-subtle bg-nexus-input/75 p-4 text-sm leading-6 text-slate-200 outline-none transition placeholder:text-slate-600 focus:border-nexus-cyan/35 focus:ring-2 focus:ring-nexus-cyan/10"
          />
          <div className="mt-2 flex items-start justify-between gap-3">
            <p id="image-prompt-help" className="text-[10px] leading-4 text-slate-600">A few descriptive details help guide the composition.</p>
            <span id="image-prompt-count" className={`shrink-0 text-[10px] ${prompt.length > 2000 ? 'text-rose-300' : 'text-slate-600'}`}>{prompt.length}/2000</span>
          </div>

          <div className="mt-5">
            <p className="mb-2 text-[10px] font-medium uppercase tracking-[0.15em] text-slate-500">Try an example</p>
            <div className="flex flex-wrap gap-2">{promptExamples.map((example, index) => <button key={example} type="button" onClick={() => setPrompt(example)} disabled={isGenerating || enhancingPrompt} className="min-h-9 rounded-lg border border-nexus-subtle bg-white/[0.025] px-3 py-2 text-left text-[10px] leading-4 text-slate-400 transition hover:border-nexus-purple/30 hover:bg-nexus-purple/[0.07] hover:text-slate-200 disabled:opacity-50">{['Dreamscape', 'Product study', 'City scene'][index]}</button>)}</div>
          </div>

          <div className="mt-4">
            <button
              type="button"
              aria-expanded={negativePromptOpen}
              aria-controls="negative-image-prompt-panel"
              onClick={() => setNegativePromptOpen((open) => !open)}
              disabled={isGenerating || enhancingPrompt}
              className="inline-flex min-h-10 items-center gap-2 rounded-lg border border-nexus-subtle bg-white/[0.025] px-3 text-[10px] font-medium text-slate-400 transition hover:bg-white/[0.05] hover:text-slate-200 disabled:opacity-50"
            >
              <ChevronDown size={13} className={`transition-transform ${negativePromptOpen ? 'rotate-180' : ''}`} />
              Negative prompt (optional)
            </button>
            {negativePromptOpen && <div id="negative-image-prompt-panel" className="mt-3">
              <label htmlFor="negative-image-prompt" className="mb-2 block text-[10px] font-medium uppercase tracking-[0.15em] text-slate-500">What should be avoided?</label>
              <textarea
                id="negative-image-prompt"
                value={negativePrompt}
                disabled={isGenerating || enhancingPrompt}
                onChange={(event) => setNegativePrompt(event.target.value)}
                placeholder="For example: blurry, watermark, unwanted text"
                rows={3}
                maxLength={2000}
                aria-describedby="negative-image-prompt-help negative-image-prompt-count"
                className="min-h-20 w-full resize-y rounded-xl border border-nexus-subtle bg-nexus-input/75 p-3 text-xs leading-5 text-slate-200 outline-none transition placeholder:text-slate-600 focus:border-nexus-cyan/35 focus:ring-2 focus:ring-nexus-cyan/10"
              />
              <div className="mt-1 flex justify-between gap-3">
                <p id="negative-image-prompt-help" className="text-[10px] leading-4 text-slate-600">Optional instructions for elements or qualities to avoid.</p>
                <span id="negative-image-prompt-count" className={`shrink-0 text-[10px] ${negativeValidation.valid ? 'text-slate-600' : 'text-rose-300'}`}>{negativePrompt.length}/2000</span>
              </div>
              {!negativeValidation.valid && <p role="alert" className="mt-2 text-[10px] text-rose-300">{negativeValidation.error}</p>}
            </div>}
          </div>

          {negativePromptUnsupported && <p role="alert" className="mt-3 text-[10px] leading-4 text-amber-200">The selected provider does not accept a separate negative prompt. Clear it or choose a provider that supports negative prompts.</p>}
          <button type="submit" disabled={!validation.valid || !negativeValidation.valid || negativePromptUnsupported || isGenerating || enhancingPrompt || isRateLimited} className="mt-6 flex min-h-12 w-full items-center justify-center gap-2 rounded-xl border border-nexus-cyan/20 bg-gradient-to-r nexus-primary-button from-slate-200 to-slate-200 px-4 text-xs font-medium text-white  transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-45">
            {isGenerating ? <><LoaderCircle size={16} className="animate-spin" />Generating image...</> : <><WandSparkles size={16} />Generate image</>}
          </button>
          {studioState.error && <p role="alert" className="mt-3 rounded-lg border border-rose-400/15 bg-rose-400/[0.06] px-3 py-2.5 text-[11px] leading-5 text-rose-200">{studioState.error}</p>}
          {image?.fallback_used && <p role="status" className="mt-3 rounded-lg border border-amber-300/15 bg-amber-300/[0.05] px-3 py-2.5 text-[10px] leading-5 text-amber-100">The selected provider hit its free limit or capacity, so another configured provider generated this image instead.</p>}
          {isRateLimited && <p role="status" aria-live="polite" className="mt-2 text-center text-[10px] text-amber-200/80">{retryRemaining >= 72000 ? 'Daily free limit reached — try again tomorrow.' : retryRemaining >= 5400 ? `You can try again in about ${Math.round(retryRemaining / 3600)} hours.` : retryRemaining >= 90 ? `You can try again in about ${Math.ceil(retryRemaining / 60)} minutes.` : `You can try again in ${retryRemaining} ${retryRemaining === 1 ? 'second' : 'seconds'}.`}</p>}
          {isGenerating && <p role="status" aria-live="polite" className="mt-3 text-center text-[10px] text-nexus-cyan/75">NEXUS is creating your image. This can take a little while.</p>}
          {!validation.valid && prompt.length > 0 && <p className="mt-3 text-[10px] text-rose-300">{validation.error}</p>}
        </GlassCard>

        <GlassCard className="relative flex min-w-0 flex-col overflow-hidden p-3 sm:p-5">
          <div className="mb-3 flex items-center justify-between gap-3 px-1">
            <div><h3 className="text-sm font-medium text-slate-100">Canvas</h3><p className="mt-1 text-[10px] text-slate-500">Generated visuals stay available while you explore NEXUS.</p></div>
            {image && <span className="shrink-0 rounded-full border border-nexus-subtle bg-black/10 px-2.5 py-1.5 text-[9px] text-slate-500">{image.width} × {image.height}</span>}
          </div>
          <div className="relative flex aspect-square w-full min-w-0 shrink-0 items-center justify-center overflow-hidden rounded-xl border border-nexus-subtle bg-nexus-background">
            <div aria-hidden="true" className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_at_50%_45%,rgba(138,172,152,0.05),transparent_45%),radial-gradient(ellipse_at_70%_70%,rgba(158,163,174,0.05),transparent_52%)]" />
            <AnimatePresence mode="wait">
              {image ? (
                <motion.div key={image.image_data_url.slice(0, 48)} initial={{ opacity: 0, scale: 0.985 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.28 }} className="absolute inset-0 z-10 flex min-w-0 items-center justify-center p-3 sm:p-5">
                  <img src={image.image_data_url} alt={`Generated image: ${image.prompt}`} className="block h-full w-full min-w-0 rounded-lg object-contain shadow-[0_16px_54px_rgba(0,0,0,.35)]" />
                </motion.div>
              ) : (
                <motion.div key="empty-canvas" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="relative z-10 mx-auto flex max-w-xs flex-col items-center px-6 py-12 text-center">
                  <div className="relative mb-5 grid h-20 w-20 place-items-center rounded-[1.65rem] border border-nexus-cyan/15 bg-gradient-to-br from-nexus-cyan/[0.08] to-nexus-purple/[0.1] text-nexus-cyan "><span aria-hidden="true" className="absolute inset-2 rounded-[1.2rem] border border-nexus-subtle" /><ImageIcon size={29} strokeWidth={1.35} /></div>
                  <p className="text-sm font-medium text-slate-300">Your next idea, visualized.</p>
                  <p className="mt-2 text-[11px] leading-5 text-slate-600">Write a prompt and generate an image. Your result will appear here.</p>
                </motion.div>
              )}
            </AnimatePresence>
            {isGenerating && image && <div role="status" aria-live="polite" className="absolute inset-x-4 top-4 z-20 flex items-center justify-center gap-2 rounded-lg border border-nexus-cyan/15 bg-nexus-sidebar/90 px-3 py-2 text-[10px] text-nexus-cyan backdrop-blur"><LoaderCircle size={14} className="animate-spin" />Creating a new image...</div>}
          </div>
          {image && <div className="mt-3 flex min-w-0 items-center justify-between gap-3 px-1">
            <p className="min-w-0 truncate text-[10px] text-slate-500" title={image.prompt}>{image.prompt}</p>
            <a href={image.image_data_url} download="nexus-generated-image.png" aria-label="Download generated PNG image" className="inline-flex min-h-10 shrink-0 items-center gap-2 rounded-lg border border-nexus-cyan/20 bg-nexus-cyan/[0.07] px-3 text-[10px] font-medium text-nexus-cyan transition hover:bg-nexus-cyan/[0.13]"><Download size={14} />Download PNG</a>
          </div>}
        </GlassCard>
      </div>

      <ImageHistoryGallery
        history={history}
        historyTotal={historyTotal}
        status={historyStatus}
        error={historyError}
        selectedItem={selectedHistoryItem}
        deletingImageId={deletingImageId}
        loadingMore={loadingMore}
        variationRequestInProgress={variationRequestInProgress.current || variationStatus === 'loading'}
        onSelect={setSelectedHistoryItem}
        onClosePreview={() => setSelectedHistoryItem(null)}
        onDelete={deleteHistoryItem}
        onRefresh={refreshHistory}
        onLoadMore={loadMoreHistory}
        onCreateVariations={openPromptVariations}
      />
      <AnimatePresence>
        {variationModalOpen && variationSource && <ImageVariationsDialog
          sourceImage={variationSource}
          providerId={selectedProviderId}
          supportsNegativePrompt={selectedImageProvider?.supportsNegativePrompt ?? true}
          status={variationStatus}
          variations={variationPrompts}
          error={variationError}
          onRetry={retryPromptVariations}
          onClose={() => setVariationModalOpen(false)}
          onGenerated={handleVariationGenerated}
        />}
      </AnimatePresence>
    </section>
  )
}
