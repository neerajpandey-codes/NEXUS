import { motion } from 'framer-motion'
import { ArrowUpRight, MessageSquareText } from 'lucide-react'
import GlassCard from '../ui/GlassCard.jsx'

export default function RecentPrompts({ prompts = [], loading = false, hasUser, error = null, onNavigate, onOpenConversation }) {
  return (
    <GlassCard className="h-full p-4 sm:p-5">
      <div className="mb-4 flex items-center justify-between gap-3">
        <div className="flex items-center gap-3"><span className="grid h-9 w-9 place-items-center rounded-xl bg-nexus-purple/10 text-nexus-purple"><MessageSquareText size={16} /></span><div><h3 className="text-sm font-medium text-slate-100">Recent prompts</h3><p className="mt-1 text-[11px] text-slate-500">From this account's saved chat history</p></div></div>
        <button type="button" onClick={() => onNavigate('AI Assistant')} className="flex min-h-11 items-center gap-1 text-[10px] text-nexus-cyan/80 transition hover:text-nexus-cyan">Open assistant<ArrowUpRight size={12} /></button>
      </div>
      {loading ? (
        <p role="status" className="py-8 text-center text-xs text-slate-500">Loading your saved activity…</p>
      ) : !hasUser ? (
        <p className="py-8 text-center text-xs leading-6 text-slate-500">Sign in or continue as a guest to see your private chat activity.</p>
      ) : error ? (
        <p role="alert" className="py-8 text-center text-xs leading-6 text-rose-300/80">{error}</p>
      ) : prompts.length === 0 ? (
        <div className="py-7 text-center">
          <p className="text-xs text-slate-400">No saved prompts yet.</p>
          <button type="button" onClick={() => onNavigate('AI Assistant')} className="mt-3 min-h-11 rounded-lg border border-nexus-subtle px-3 text-[10px] text-nexus-cyan/80 transition hover:border-nexus-cyan/25 hover:text-nexus-cyan">Start your first chat</button>
        </div>
      ) : (
        <div className="divide-y divide-white/[0.055]">
          {prompts.map((prompt, index) => (
            <motion.button key={`${prompt.conversationId}-${prompt.id}`} type="button" onClick={() => onOpenConversation(prompt.conversationId)} initial={{ opacity: 0, x: 8 }} animate={{ opacity: 1, x: 0 }} transition={{ delay: 0.08 + index * 0.05 }} whileHover={{ x: 3 }} whileTap={{ scale: 0.99 }} className="group flex min-h-11 w-full items-start gap-3 py-3 text-left first:pt-1 last:pb-0">
              <span className="mt-0.5 grid h-7 w-7 shrink-0 place-items-center rounded-lg bg-nexus-purple/10 text-purple-300"><MessageSquareText size={13} /></span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[11px] font-medium text-slate-300 transition group-hover:text-white sm:text-xs">{prompt.prompt}</span>
                <span className="mt-1.5 block truncate text-[9px] text-slate-600">{prompt.conversationTitle}</span>
              </span>
            </motion.button>
          ))}
        </div>
      )}
    </GlassCard>
  )
}
