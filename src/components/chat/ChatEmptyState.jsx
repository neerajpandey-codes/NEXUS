import { motion } from 'framer-motion'
import { Command, Sparkles } from 'lucide-react'
import { suggestedPrompts } from '../../data/chatData.js'

export default function ChatEmptyState({ onSuggest }) {
  return (
    <div className="flex h-full flex-col items-center justify-center px-4 py-10 text-center">
      <motion.div initial={{ scale: 0.9, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} className="relative mb-5 grid h-16 w-16 place-items-center rounded-2xl border border-nexus-subtle bg-nexus-elevated text-slate-200">
        <Command size={27} strokeWidth={1.5} />
      </motion.div>
      <p className="text-[11px] font-medium uppercase tracking-[0.18em] text-slate-500">A little more clarity starts here</p>
      <h2 className="mt-2 text-2xl font-semibold tracking-tight text-white sm:text-[28px]">What can I help you with?</h2>
      <p className="mt-2 max-w-md text-sm leading-6 text-slate-500">Explore an idea, work through a challenge, or turn a rough thought into a plan.</p>
      <div className="mt-6 grid w-full max-w-2xl grid-cols-1 gap-2.5 sm:grid-cols-3">
        {suggestedPrompts.map((prompt, index) => <motion.button key={prompt} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} whileHover={{ y: -2 }} whileTap={{ scale: 0.98 }} transition={{ delay: 0.1 + index * 0.07 }} type="button" onClick={() => onSuggest(prompt)} className="rounded-xl border border-nexus-subtle bg-white/[0.025] px-4 py-3.5 text-left text-[13px] leading-5 text-slate-400 transition hover:border-nexus-border hover:bg-white/[0.04] hover:text-slate-200">{prompt}</motion.button>)}
      </div>
    </div>
  )
}
