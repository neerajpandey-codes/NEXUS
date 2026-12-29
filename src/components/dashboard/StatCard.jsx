import { motion } from 'framer-motion'
import GlassCard from '../ui/GlassCard.jsx'

const tones = {
  cyan: 'bg-nexus-cyan/15 text-nexus-cyan ring-1 ring-nexus-cyan/30',
  purple: 'bg-nexus-purple/15 text-nexus-purple ring-1 ring-nexus-purple/30',
  blue: 'bg-sky-400/15 text-sky-300 ring-1 ring-sky-400/30',
  green: 'bg-emerald-400/15 text-emerald-300 ring-1 ring-emerald-400/30',
}

export default function StatCard({ stat, index }) {
  const Icon = stat.icon

  return (
    <motion.div initial={{ opacity: 0, y: 14 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.35, delay: index * 0.07 }} whileHover={{ y: -3 }} whileTap={{ scale: 0.99 }}>
      <GlassCard className="group relative h-full overflow-hidden p-4 transition-colors duration-300 hover:border-nexus-border sm:p-5">
        <div className="pointer-events-none absolute -right-8 -top-10 h-28 w-28 rounded-full bg-nexus-purple/[0.06] blur-2xl transition-opacity group-hover:opacity-150" />
        <div className="relative flex items-start justify-between gap-3">
          <div>
            <p className="text-[11px] font-medium text-nexus-muted sm:text-xs">{stat.label}</p>
          <p className="mt-3 text-2xl font-semibold tracking-tight text-white sm:text-[28px]">{stat.value}</p>
          </div>
          <span className={`grid h-9 w-9 shrink-0 place-items-center rounded-xl ${tones[stat.tone]}`}><Icon size={17} strokeWidth={1.8} /></span>
        </div>
        <div className="relative mt-4 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[10px]">
          <span className="text-nexus-muted">{stat.detail}</span>
        </div>
      </GlassCard>
    </motion.div>
  )
}
