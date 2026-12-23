import { useEffect, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { Download, Image as ImageIcon, LoaderCircle, Sparkles, Trash2, X } from 'lucide-react'
import { useAuthenticatedImage } from '../../hooks/useAuthenticatedImage.js'
import { useModalFocus } from '../../hooks/useModalFocus.js'

function formatDate(value) {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? 'Date unavailable' : date.toLocaleString()
}

function HistoryThumbnail({ item, onSelect }) {
  const containerRef = useRef(null)
  const [visible, setVisible] = useState(false)
  const image = useAuthenticatedImage(item.image_id, { enabled: visible })

  useEffect(() => {
    const target = containerRef.current
    if (!target) return undefined
    if (typeof IntersectionObserver === 'undefined') {
      setVisible(true)
      return undefined
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setVisible(true)
        observer.disconnect()
      }
    }, { rootMargin: '160px' })
    observer.observe(target)
    return () => observer.disconnect()
  }, [])

  return <button ref={containerRef} type="button" onClick={() => onSelect(item)} aria-label={`View image: ${item.prompt}`} className="block aspect-square w-full overflow-hidden bg-nexus-background focus-visible:outline focus-visible:outline-2 focus-visible:outline-nexus-cyan">
    {image.url
      ? <img src={image.url} alt={item.prompt} loading="lazy" className="h-full w-full object-cover transition duration-300 group-hover:scale-[1.03]" />
      : <span role={image.status === 'error' ? 'img' : 'status'} aria-label={image.status === 'error' ? 'Image unavailable' : 'Loading image'} className="grid h-full w-full place-items-center text-[10px] text-slate-600">
        {image.status === 'loading' ? <LoaderCircle size={17} className="animate-spin" aria-hidden="true" /> : image.status === 'error' ? 'Image unavailable' : <ImageIcon size={18} aria-hidden="true" />}
      </span>}
  </button>
}

function HistoryPreview({ item, onClose }) {
  const image = useAuthenticatedImage(item.image_id)
  const dialogRef = useModalFocus({ onEscape: onClose })

  return <motion.div key="history-preview" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="fixed inset-0 z-[100] flex items-center justify-center bg-nexus-background/90 p-3 backdrop-blur-md sm:p-6" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}>
    <motion.div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby="history-preview-title" tabIndex={-1} initial={{ opacity: 0, y: 12, scale: 0.98 }} animate={{ opacity: 1, y: 0, scale: 1 }} className="relative flex max-h-full w-full max-w-5xl flex-col overflow-hidden rounded-2xl border border-nexus-border bg-nexus-panel shadow-[0_30px_100px_rgba(0,0,0,.55)]">
      <div className="flex items-start justify-between gap-4 border-b border-nexus-subtle p-4 sm:p-5">
        <div className="min-w-0"><h3 id="history-preview-title" className="text-sm font-medium text-white">Saved image</h3><p className="mt-1 text-[10px] text-slate-500">{formatDate(item.created_at)}</p></div>
        <button type="button" onClick={onClose} aria-label="Close image preview" className="grid min-h-10 min-w-10 shrink-0 place-items-center rounded-lg border border-nexus-subtle text-slate-300 hover:bg-white/[0.06]"><X size={16} /></button>
      </div>
      <div className="min-h-0 overflow-auto p-3 sm:p-5">
        {image.url
          ? <img src={image.url} alt={item.prompt} className="mx-auto max-h-[65vh] max-w-full rounded-lg object-contain" />
          : image.status === 'error'
            ? <div className="mx-auto grid min-h-48 max-w-xl place-items-center gap-2 text-center"><p role="alert" className="text-xs text-rose-200">{image.error}</p><button type="button" onClick={image.retry} className="min-h-10 rounded-lg border border-nexus-border px-4 text-[10px] text-slate-200">Retry image</button></div>
            : <div role="status" className="grid min-h-48 place-items-center gap-2 text-xs text-slate-400"><LoaderCircle size={18} className="animate-spin" />Loading saved image...</div>}
        <div className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
          <div className="min-w-0"><p className="text-[9px] font-medium uppercase tracking-[0.15em] text-slate-500">Original prompt</p><p className="mt-1 whitespace-pre-wrap break-words text-xs leading-5 text-slate-200">{item.prompt}</p></div>
          {image.url
            ? <a href={image.url} download={`nexus-image-${item.image_id}.png`} className="inline-flex min-h-10 shrink-0 items-center justify-center gap-2 rounded-lg border border-nexus-cyan/20 bg-nexus-cyan/[0.07] px-3 text-[10px] font-medium text-nexus-cyan"><Download size={14} />Download PNG</a>
            : <button type="button" disabled className="inline-flex min-h-10 shrink-0 items-center justify-center gap-2 rounded-lg border border-nexus-cyan/20 bg-nexus-cyan/[0.07] px-3 text-[10px] font-medium text-nexus-cyan disabled:opacity-50"><Download size={14} />Download PNG</button>}
        </div>
      </div>
    </motion.div>
  </motion.div>
}

export default function ImageHistoryGallery({
  history,
  historyTotal,
  status,
  error,
  selectedItem,
  deletingImageId,
  loadingMore,
  variationRequestInProgress,
  onSelect,
  onClosePreview,
  onDelete,
  onRefresh,
  onLoadMore,
  onCreateVariations,
}) {
  return <>
    <section aria-labelledby="image-history-heading" className="mt-8">
      <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="text-[10px] font-medium uppercase tracking-[0.18em] text-nexus-cyan/65">Your creations</p>
          <h3 id="image-history-heading" className="mt-1 text-lg font-semibold text-white">Image History</h3>
          <p className="mt-1 text-[11px] text-slate-500">Saved images stay available after you leave Image Studio.</p>
        </div>
        {status !== 'loading' && <button type="button" onClick={onRefresh} className="min-h-10 rounded-lg border border-nexus-subtle bg-white/[0.025] px-3 text-[10px] text-slate-300 transition hover:bg-white/[0.06]">Refresh history</button>}
      </div>

      {error && <p role="alert" className="mb-4 rounded-lg border border-rose-400/15 bg-rose-400/[0.06] px-3 py-2.5 text-[11px] leading-5 text-rose-200">{error}</p>}
      {status === 'loading' && <div role="status" className="flex min-h-28 items-center justify-center gap-2 rounded-xl border border-nexus-subtle bg-white/[0.015] text-xs text-slate-400"><LoaderCircle size={15} className="animate-spin" />Loading saved images...</div>}
      {status === 'error' && <div className="rounded-xl border border-nexus-subtle bg-white/[0.015] p-6 text-center"><p className="text-xs text-slate-400">Image history is temporarily unavailable.</p><button type="button" onClick={onRefresh} className="mt-3 min-h-10 rounded-lg border border-nexus-cyan/20 px-4 text-[10px] text-nexus-cyan">Try again</button></div>}
      {status === 'ready' && history.length === 0 && <div className="rounded-xl border border-dashed border-nexus-subtle bg-white/[0.015] px-4 py-10 text-center"><ImageIcon className="mx-auto text-slate-600" size={23} /><p className="mt-3 text-xs font-medium text-slate-300">No saved images yet</p><p className="mt-1 text-[10px] text-slate-600">Generated images will appear here automatically.</p></div>}
      {status === 'ready' && history.length > 0 && <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
        {history.map((item) => <article key={item.image_id} className="group min-w-0 overflow-hidden rounded-xl border border-nexus-subtle bg-nexus-panel/75 shadow-[0_12px_35px_rgba(0,0,0,.12)]">
          <HistoryThumbnail item={item} onSelect={onSelect} />
          <div className="p-3">
            <p className="line-clamp-2 min-h-8 text-[10px] leading-4 text-slate-300" title={item.prompt}>{item.prompt}</p>
            <div className="mt-2 flex items-center justify-between gap-2">
              <time dateTime={item.created_at} className="min-w-0 truncate text-[9px] text-slate-600">{formatDate(item.created_at)}</time>
              <button type="button" onClick={() => onDelete(item)} disabled={deletingImageId === item.image_id} aria-label={`Delete image: ${item.prompt}`} className="grid min-h-9 min-w-9 shrink-0 place-items-center rounded-lg text-slate-500 transition hover:bg-rose-400/10 hover:text-rose-300 disabled:opacity-50"><Trash2 size={14} /></button>
            </div>
            <button type="button" onClick={() => onCreateVariations(item)} disabled={variationRequestInProgress} aria-label={`Create variations from: ${item.prompt}`} className="mt-2 inline-flex min-h-9 w-full items-center justify-center gap-1.5 rounded-lg border border-nexus-purple/20 bg-nexus-purple/[0.06] px-2 text-[9px] font-medium text-nexus-cyan transition hover:bg-nexus-purple/[0.12] disabled:cursor-not-allowed disabled:opacity-50"><Sparkles size={12} />Create Variations</button>
          </div>
        </article>)}
      </div>}
      {status === 'ready' && history.length < historyTotal && <div className="mt-5 text-center"><button type="button" onClick={onLoadMore} disabled={loadingMore} className="inline-flex min-h-11 items-center justify-center gap-2 rounded-lg border border-nexus-subtle bg-white/[0.025] px-5 text-[10px] text-slate-300 transition hover:bg-white/[0.06] disabled:opacity-50">{loadingMore && <LoaderCircle size={13} className="animate-spin" />}{loadingMore ? 'Loading...' : 'Load more images'}</button></div>}
    </section>

    <AnimatePresence>
      {selectedItem && <HistoryPreview key={selectedItem.image_id} item={selectedItem} onClose={onClosePreview} />}
    </AnimatePresence>
  </>
}
