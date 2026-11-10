import { LoaderCircle, RotateCcw, Sparkles } from 'lucide-react'

export default function PromptEnhanceControl({
  isEnhancing,
  disabled,
  canRestore,
  feedback,
  error,
  onEnhance,
  onRestore,
}) {
  return <div className="flex flex-col items-end gap-1.5">
    <div className="flex flex-wrap justify-end gap-2">
      {canRestore && <button type="button" onClick={onRestore} disabled={isEnhancing} className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-white/[0.08] bg-white/[0.025] px-2.5 text-[10px] text-slate-400 transition hover:bg-white/[0.06] hover:text-slate-200 disabled:opacity-50"><RotateCcw size={12} />Restore original</button>}
      <button type="button" onClick={onEnhance} disabled={disabled || isEnhancing} className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-nexus-cyan/20 bg-nexus-cyan/[0.07] px-2.5 text-[10px] font-medium text-nexus-cyan transition hover:bg-nexus-cyan/[0.12] disabled:cursor-not-allowed disabled:opacity-45">
        {isEnhancing ? <LoaderCircle size={13} className="animate-spin" /> : <Sparkles size={13} />}
        {isEnhancing ? 'Enhancing...' : 'Enhance prompt'}
      </button>
    </div>
    {error && <p role="alert" className="text-right text-[10px] leading-4 text-rose-300">{error}</p>}
    {!error && feedback && <p role="status" aria-live="polite" className="text-right text-[10px] leading-4 text-emerald-300/80">{feedback}</p>}
  </div>
}
