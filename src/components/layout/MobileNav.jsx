import { motion } from 'framer-motion'
import { BrainCircuit, LayoutDashboard, ListTodo, Menu, MessageSquareText } from 'lucide-react'

const quickItems = [
  { label: 'Dashboard', short: 'Home', icon: LayoutDashboard },
  { label: 'AI Assistant', short: 'Assistant', icon: MessageSquareText },
  { label: 'My Tasks', short: 'Tasks', icon: ListTodo },
  { label: 'Personal Memory', short: 'Memory', icon: BrainCircuit },
]

export default function MobileNav({ activePage, onNavigate, onOpenMenu }) {
  const onSecondaryPage = !quickItems.some(({ label }) => label === activePage)
  return (
    <nav aria-label="Mobile navigation" className="fixed inset-x-0 bottom-0 z-40 grid grid-cols-5 border-t border-nexus-border bg-nexus-sidebar/95 px-1 pb-[max(8px,env(safe-area-inset-bottom))] pt-1.5 backdrop-blur-xl md:hidden">
      {quickItems.map(({ label, short, icon: Icon }) => {
        const active = activePage === label
        return <button key={label} type="button" onClick={() => onNavigate(label)} aria-label={label} aria-current={active ? 'page' : undefined} className={`relative flex min-h-12 flex-col items-center justify-center gap-0.5 rounded-xl px-0.5 text-[8px] transition-colors sm:min-h-14 sm:text-[9px] ${active ? 'text-nexus-cyan' : 'text-slate-500'}`}>
          {active && <motion.span layoutId="mobile-active-nav" className="absolute inset-x-2 top-0 h-0.5 rounded-full bg-nexus-cyan shadow-[0_0_12px_#22D3EE]" />}
          <Icon size={18} strokeWidth={active ? 2 : 1.7} /><span className="max-w-full truncate">{short}</span>
        </button>
      })}
      <button type="button" onClick={onOpenMenu} aria-label="More navigation" aria-current={onSecondaryPage ? 'page' : undefined} className={`relative flex min-h-12 flex-col items-center justify-center gap-0.5 rounded-xl px-0.5 text-[8px] sm:min-h-14 sm:text-[9px] ${onSecondaryPage ? 'text-nexus-cyan' : 'text-slate-500'}`}>
        {onSecondaryPage && <motion.span className="absolute inset-x-2 top-0 h-0.5 rounded-full bg-nexus-cyan" />}
        <Menu size={18} /><span>More</span>
      </button>
    </nav>
  )
}
