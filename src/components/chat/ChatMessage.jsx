import { motion } from 'framer-motion'
import { AlertCircle, Check, Command, Copy, RotateCcw, Sparkles, Square, Volume2 } from 'lucide-react'
import { useState } from 'react'
import { normalizeSources } from '../../lib/sources.js'
import ChatMarkdown from './ChatMarkdown.jsx'
import TaskProposalCard from './TaskProposalCard.jsx'
import TaskEditProposalCard from './TaskEditProposalCard.jsx'
import TaskDeleteProposalCard from './TaskDeleteProposalCard.jsx'
import ActionProposalCard from './ActionProposalCard.jsx'
import StudyProposalCard from './StudyProposalCard.jsx'

export default function ChatMessage({ message, onConfirmTask, onCancelTask, onConfirmTaskEdit, onCancelTaskEdit, onConfirmTaskDelete, onCancelTaskDelete, onConfirmAction, onCancelAction, onConfirmStudy, onCancelStudy, onOpenStudy, voiceOutputEnabled = true, isSpeaking = false, onToggleSpeak, onRetry }) {
  const [copied, setCopied] = useState(false)
  const isAssistant = message.role === 'assistant'
  const sources = isAssistant ? normalizeSources(message.sources) : []

  const copyMessage = async () => {
    try {
      await navigator.clipboard.writeText(message.content)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1400)
    } catch {
      setCopied(false)
    }
  }

  return (
    <motion.article initial={{ opacity: 0, y: 10, scale: 0.99 }} animate={{ opacity: 1, y: 0, scale: 1 }} transition={{ duration: 0.24 }} className={`flex gap-3 ${isAssistant ? 'items-start' : 'flex-row-reverse items-start'}`}>
      <span className={`grid h-8 w-8 shrink-0 place-items-center rounded-xl border ${isAssistant ? 'border-nexus-cyan/35 bg-nexus-cyan/15 text-nexus-cyan' : 'border-nexus-cyan/50 bg-nexus-cyan text-[#06231a]'}`}>
        {isAssistant ? <Command size={15} /> : <span className="text-[10px] font-semibold">AM</span>}
      </span>
      <div className={`group min-w-0 ${isAssistant ? 'flex-1' : 'max-w-[85%] text-right sm:max-w-[72%]'}`}>
        <div className={`mb-1.5 flex items-center gap-2 text-[11px] font-medium ${isAssistant ? 'text-nexus-cyan' : 'justify-end text-slate-300'}`}>
          <span>{isAssistant ? 'NEXUS' : 'You'}</span><span className="text-nexus-muted">{message.time ?? 'Now'}</span>
        </div>
        <div className={`text-left text-base leading-[1.7] ${isAssistant ? message.isError ? 'rounded-2xl border border-rose-400/20 bg-rose-400/[0.06] px-4 py-3 text-rose-200' : 'rounded-2xl border border-nexus-subtle bg-nexus-panel/80 px-4 py-3 text-slate-100 shadow-[0_8px_24px_rgb(0_0_0/0.25)]' : 'inline-block whitespace-pre-wrap rounded-[22px] border border-nexus-cyan/30 bg-nexus-cyan/[0.16] px-4 py-3 text-white shadow-[0_8px_24px_rgb(var(--nexus-cyan)/0.10)]'}`}>
          {isAssistant && message.isError && <AlertCircle aria-hidden="true" size={14} className="mb-2 text-rose-300" />}
          {isAssistant ? <ChatMarkdown content={message.content} /> : message.content}
          {isAssistant && message.isError && message.retryContent && onRetry && (
            <button type="button" onClick={() => onRetry(message)} className="mt-3 inline-flex min-h-9 items-center gap-1.5 rounded-full border border-rose-300/25 px-3 text-xs font-medium text-rose-100 transition hover:bg-rose-300/10">
              <RotateCcw size={13} aria-hidden="true" /> Retry
            </button>
          )}
        </div>
        {isAssistant && message.taskProposal && <TaskProposalCard
          proposal={message.taskProposal}
          status={message.taskProposal.status}
          error={message.taskProposal.error}
          onConfirm={() => onConfirmTask?.(message.id)}
          onCancel={() => onCancelTask?.(message.id)}
        />}
        {isAssistant && message.taskEditProposal && <TaskEditProposalCard
          proposal={message.taskEditProposal}
          status={message.taskEditProposal.status}
          error={message.taskEditProposal.error}
          onConfirm={() => onConfirmTaskEdit?.(message.id)}
          onCancel={() => onCancelTaskEdit?.(message.id)}
        />}
        {isAssistant && message.taskDeleteProposal && <TaskDeleteProposalCard
          proposal={message.taskDeleteProposal}
          status={message.taskDeleteProposal.status}
          error={message.taskDeleteProposal.error}
          onConfirm={() => onConfirmTaskDelete?.(message.id)}
          onCancel={() => onCancelTaskDelete?.(message.id)}
        />}
        {isAssistant && message.actionProposal && <ActionProposalCard
          proposal={message.actionProposal}
          status={message.actionProposal.status}
          error={message.actionProposal.error}
          onConfirm={() => onConfirmAction?.(message.id)}
          onCancel={() => onCancelAction?.(message.id)}
        />}
        {isAssistant && message.studyProposal && <StudyProposalCard
          proposal={message.studyProposal}
          status={message.studyProposal.status}
          error={message.studyProposal.error}
          onConfirm={() => onConfirmStudy?.(message.id)}
          onCancel={() => onCancelStudy?.(message.id)}
          onOpenStudy={onOpenStudy}
        />}
        {sources.length > 0 && <section aria-label="Sources" className="mt-3 rounded-xl border border-nexus-subtle bg-nexus-input/70 p-3">
          <h3 className="mb-2 text-[9px] font-medium uppercase tracking-[0.14em] text-slate-500">Sources</h3>
          <ul className="space-y-1.5">{sources.map((source) => <li key={source.url}>
            <a href={source.url} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer" className="block truncate text-[10px] text-nexus-cyan/80 underline decoration-nexus-cyan/20 underline-offset-2 hover:text-nexus-cyan" title={source.url}>{source.title}</a>
          </li>)}</ul>
        </section>}
        {isAssistant && voiceOutputEnabled && onToggleSpeak && <button type="button" onClick={() => onToggleSpeak(message)} aria-pressed={isSpeaking} aria-label={isSpeaking ? 'Stop speaking this response' : 'Listen to this response'} className={`mt-1.5 mr-1 inline-flex items-center gap-1 rounded px-1.5 py-1 text-[9px] transition hover:text-slate-300 ${isSpeaking ? 'text-nexus-cyan' : 'text-slate-600 opacity-100 sm:opacity-0 sm:group-hover:opacity-100'}`}>{isSpeaking ? <Square size={11} /> : <Volume2 size={11} />}{isSpeaking ? 'Stop' : 'Listen'}</button>}
        {isAssistant && <button type="button" onClick={copyMessage} aria-label={copied ? 'Copied response' : 'Copy response'} className="mt-1.5 flex items-center gap-1 rounded px-1.5 py-1 text-[9px] text-slate-600 opacity-100 transition hover:text-slate-300 sm:opacity-0 sm:group-hover:opacity-100">{copied ? <Check size={11} /> : <Copy size={11} />}{copied ? 'Copied' : 'Copy'}</button>}
      </div>
    </motion.article>
  )
}
