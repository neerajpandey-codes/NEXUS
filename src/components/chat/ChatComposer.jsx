import { useEffect, useRef, useState } from 'react'
import { ArrowUp, FileText, Globe2, Mic, Paperclip, Sparkles, Square, X } from 'lucide-react'
import { appendTranscript, createVoiceInput, isVoiceInputSupported } from '../../lib/voice.js'

export default function ChatComposer({
  onSend,
  disabled,
  enterToSend = true,
  documents = [],
  uploadProgress,
  uploading = false,
  uploadError,
  onUpload,
  onRemoveDocument,
  onSummarize,
  webSearchEnabled = false,
  onToggleWebSearch,
  voiceInputEnabled = true,
}) {
  const [value, setValue] = useState('')
  const fileInputRef = useRef(null)
  const [voiceState, setVoiceState] = useState('idle')
  const [voiceInterim, setVoiceInterim] = useState('')
  const [voiceError, setVoiceError] = useState(null)
  const voiceRef = useRef(null)
  const voiceSupported = isVoiceInputSupported()

  useEffect(() => () => voiceRef.current?.cancel(), [])

  const toggleVoice = () => {
    if (voiceState === 'listening') { voiceRef.current?.stop(); return }
    setVoiceError(null)
    setVoiceInterim('')
    const input = createVoiceInput({
      // Transcription goes into the editable composer only. It is never
      // auto-sent, so task create/edit/delete still need explicit send +
      // the existing proposal confirmation.
      onTranscript: (text) => { setValue((current) => appendTranscript(current, text)); setVoiceInterim('') },
      onInterim: setVoiceInterim,
      onStateChange: (next, error) => {
        setVoiceState(next === 'unsupported' ? 'idle' : next)
        if (error) { setVoiceError(error); setVoiceInterim('') }
      },
    })
    voiceRef.current = input
    input.start()
  }

  const submit = (event) => {
    event.preventDefault()
    const message = value.trim()
    if (!message || disabled) return
    onSend(message)
    setValue('')
  }

  return (
    <form onSubmit={submit} className="rounded-2xl border border-nexus-border bg-nexus-panel p-1 transition-colors focus-within:border-nexus-cyan/45">
      <div className="rounded-2xl bg-nexus-panel/95 p-3 sm:p-3.5">
        {documents.length > 0 && <div className="mb-2" aria-label="Attached PDF documents">
          <div className="flex flex-wrap gap-2">
            {documents.map((document) => {
              const ocrPageCount = document.ocrPageCount ?? (document.pages ?? []).filter((page) => ['ocr', 'mixed'].includes(page.extractionMethod)).length
              return <span key={document.documentId} className="inline-flex max-w-full items-center gap-2 rounded-lg border border-nexus-subtle bg-white/[0.035] px-2.5 py-1.5 text-[10px] text-slate-300">
                <FileText size={13} className="shrink-0 text-nexus-cyan" />
                <span className="max-w-[180px] truncate" title={document.filename}>{document.filename}</span>
                <span className="shrink-0 text-slate-600">{document.unavailable ? 'Re-upload required' : `${document.pageCount} pages`}</span>
                {!document.unavailable && ocrPageCount > 0 && <span className="shrink-0 text-nexus-cyan/70">OCR · {ocrPageCount} pages</span>}
                <button type="button" onClick={() => onRemoveDocument?.(document)} aria-label={`Remove ${document.filename}`} className="grid h-7 w-7 shrink-0 place-items-center rounded-md text-slate-500 hover:bg-white/5 hover:text-rose-300"><X size={13} /></button>
              </span>
            })}
          </div>
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2 px-1">
            <p className="text-[10px] text-slate-500">Relevant passages from these PDFs are included with each message.</p>
            <button type="button" onClick={onSummarize} disabled={disabled || documents.some((document) => document.unavailable)} className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-nexus-cyan/15 px-2.5 text-[10px] text-nexus-cyan/85 transition hover:bg-nexus-cyan/[0.06] disabled:cursor-not-allowed disabled:opacity-40"><Sparkles size={12} />Summarize PDFs</button>
          </div>
        </div>}
        <label htmlFor="chat-message" className="sr-only">Message NEXUS</label>
        <textarea id="chat-message" rows={2} value={value} onChange={(event) => setValue(event.target.value)} onKeyDown={(event) => {
          if (enterToSend && event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); event.currentTarget.form?.requestSubmit() }
        }} disabled={disabled} placeholder="Message NEXUS..." className="max-h-32 min-h-[48px] w-full resize-y border-0 bg-transparent px-1 py-1 text-[12px] leading-6 text-slate-200 outline-none placeholder:text-slate-600 focus:ring-0 disabled:opacity-60 sm:text-[13px]" />
          <div className="flex items-center justify-between border-t border-nexus-subtle pt-2.5">
          <input ref={fileInputRef} type="file" accept=".pdf,application/pdf" className="sr-only" aria-label="Choose a PDF document" onChange={(event) => {
            const file = event.target.files?.[0]
            if (file) onUpload?.(file)
            event.target.value = ''
          }} />
          <button type="button" onClick={() => fileInputRef.current?.click()} disabled={disabled || uploading} title="Attach a PDF document" aria-label="Attach a PDF document" className="grid h-11 w-11 place-items-center rounded-lg text-slate-500 transition hover:bg-white/5 hover:text-nexus-cyan disabled:cursor-not-allowed disabled:opacity-40"><Paperclip size={16} /></button>
          <button type="button" aria-pressed={webSearchEnabled} onClick={() => onToggleWebSearch?.(!webSearchEnabled)} disabled={disabled} className={`flex min-h-11 items-center gap-2 rounded-lg border px-3 text-[10px] transition disabled:cursor-not-allowed disabled:opacity-50 ${webSearchEnabled ? 'border-nexus-cyan/30 bg-nexus-cyan/[0.08] text-nexus-cyan' : 'border-transparent text-slate-500 hover:bg-white/5 hover:text-slate-300'}`}><Globe2 size={14} />Web search<span className={`h-1.5 w-1.5 rounded-full ${webSearchEnabled ? 'bg-nexus-cyan' : 'bg-slate-700'}`} /></button>
          {voiceInputEnabled && <button type="button" onClick={toggleVoice} disabled={disabled || voiceState === 'processing'} aria-pressed={voiceState === 'listening'} aria-label={voiceState === 'listening' ? 'Stop voice input' : 'Start voice input'} title={voiceSupported ? 'Speak instead of typing (push to talk)' : 'Voice input needs Chrome or Edge'} className={`grid h-11 w-11 shrink-0 place-items-center rounded-lg transition disabled:cursor-not-allowed disabled:opacity-40 ${voiceState === 'listening' ? 'bg-rose-400/15 text-rose-300' : 'text-slate-500 hover:bg-white/5 hover:text-nexus-cyan'}`}>{voiceState === 'listening' ? <Square size={15} /> : <Mic size={16} />}</button>}
          <div className="flex items-center gap-3"><span className="hidden text-[9px] text-slate-600 sm:block">{enterToSend ? 'Enter to send · Shift + Enter for a new line' : 'Use the send button to send'}</span><button type="submit" aria-label="Send message" disabled={disabled || !value.trim()} className="grid h-11 w-11 place-items-center rounded-xl bg-gradient-to-br nexus-primary-button from-nexus-purple to-indigo-500 text-white shadow-[0_4px_18px_rgba(99,102,241,.25)] transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-40"><ArrowUp size={18} /></button></div>
        </div>
        {uploadProgress && <p role="status" className="mt-2 px-1 text-[10px] text-nexus-cyan/80">{uploadProgress.percent < 100 ? `Uploading ${uploadProgress.filename} - ${uploadProgress.percent}%` : `Extracting text and checking scanned pages in ${uploadProgress.filename}...`}</p>}
        {uploadError && <p role="alert" className="mt-2 px-1 text-[10px] text-rose-300">{uploadError}</p>}
        {voiceState === 'listening' && <p role="status" className="mt-2 flex items-center gap-2 px-1 text-[10px] text-rose-300"><span className="h-2 w-2 animate-pulse rounded-full bg-rose-400" />Listening… tap the square to stop.{voiceInterim && <span className="text-slate-400">“{voiceInterim}”</span>}</p>}
        {voiceState === 'processing' && <p role="status" className="mt-2 px-1 text-[10px] text-slate-400">Processing speech…</p>}
        {voiceError && <p role="alert" className="mt-2 px-1 text-[10px] text-rose-300">{voiceError}</p>}
        {voiceInputEnabled && voiceSupported && voiceState === 'idle' && !voiceError && <p className="mt-2 px-1 text-[9px] text-slate-600">Voice uses your browser's speech service; the transcript appears above for you to edit before sending.</p>}
      </div>
    </form>
  )
}
