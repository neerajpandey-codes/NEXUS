import { motion } from 'framer-motion'
import { ChevronLeft, Command, PanelLeftClose, PanelLeftOpen } from 'lucide-react'
import { primaryNavigationItems, secondaryNavigationItems } from './navigation.js'
import BackendStatusIndicator from '../ui/BackendStatusIndicator.jsx'

export default function Sidebar({ activePage, onNavigate, backendHealth, collapsed, onToggle }) {
  return (
    <motion.aside
      animate={{ width: collapsed ? 64 : 232 }}
      transition={{ type: 'spring', stiffness: 260, damping: 30 }}
      className="relative z-20 hidden shrink-0 flex-col border-r border-nexus-subtle bg-nexus-sidebar/95 px-2.5 py-4 backdrop-blur-xl md:flex"
    >
      <div className={`mb-7 flex h-11 items-center ${collapsed ? 'justify-center' : 'gap-3 px-2'}`}>
        <div className="grid h-10 w-10 shrink-0 place-items-center rounded-xl border border-nexus-cyan/35 bg-nexus-cyan/15 text-nexus-cyan shadow-[0_0_20px_rgb(var(--nexus-cyan)/0.16)]">
          <Command size={20} strokeWidth={1.8} />
        </div>
        {!collapsed && (
          <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="overflow-hidden whitespace-nowrap">
            <div className="text-[15px] font-semibold tracking-[0.2em] text-nexus-text">NEXUS</div>
            <div className="mt-0.5 text-[9px] uppercase tracking-[0.07em] text-nexus-muted">Personal AI Assistant</div>
          </motion.div>
        )}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto pb-3">
      {!collapsed && <p className="mb-3 px-3 text-[10px] font-medium uppercase tracking-[0.2em] text-slate-600">Workspace</p>}
      <nav aria-label="Main navigation" className="space-y-1.5">
        {primaryNavigationItems.map(({ label, icon: Icon }) => {
          const active = activePage === label
          return (
            <button
              key={label}
              type="button"
              onClick={() => onNavigate(label)}
              aria-current={active ? 'page' : undefined}
              title={collapsed ? label : undefined}
              className={`group relative flex h-11 w-full items-center gap-3 overflow-hidden rounded-xl px-3 text-left text-sm transition-colors ${
                active
                  ? 'font-semibold text-white'
                  : 'text-nexus-muted hover:bg-white/[0.04] hover:text-white'
              } ${collapsed ? 'justify-center px-0' : ''}`}
            >
              {active && (
                <motion.span
                  layoutId="active-nav-indicator"
                  className="absolute inset-0 rounded-xl border border-nexus-cyan/35 bg-nexus-cyan/[0.13] shadow-[inset_0_1px_0_rgb(255_255_255/0.05)]"
                  transition={{ type: 'spring', stiffness: 360, damping: 32 }}
                />
              )}
              {active && <motion.span layoutId="active-nav-rail" className="absolute bottom-2 left-0 top-2 w-1 rounded-r bg-nexus-cyan" />}
              <Icon size={18} strokeWidth={active ? 2 : 1.7} className={`relative z-10 shrink-0 ${active ? 'text-nexus-cyan' : 'group-hover:text-slate-200'}`} />
              {!collapsed && <span className="relative z-10 whitespace-nowrap">{label}</span>}
              {active && !collapsed && <ChevronLeft size={14} className="relative z-10 ml-auto rotate-180 text-nexus-cyan" />}
            </button>
          )
        })}
      </nav>

      {!collapsed && <p className="mb-2 mt-6 px-3 text-[9px] font-medium uppercase tracking-[0.18em] text-slate-600">More tools</p>}
      <nav aria-label="Additional tools" className="mt-1 space-y-1">
        {secondaryNavigationItems.map(({ label, icon: Icon }) => {
          const active = activePage === label
          return <button key={label} type="button" onClick={() => onNavigate(label)} aria-current={active ? 'page' : undefined}
            title={collapsed ? label : undefined}
            className={`group flex h-10 w-full items-center gap-3 rounded-xl px-3 text-left text-[13px] transition-colors ${active ? 'border border-nexus-cyan/35 bg-nexus-cyan/[0.13] font-semibold text-white' : 'border border-transparent text-nexus-muted hover:bg-white/[0.05] hover:text-white'} ${collapsed ? 'justify-center px-0' : ''}`}>
            <Icon size={16} strokeWidth={active ? 2 : 1.7} className={`shrink-0 ${active ? 'text-nexus-cyan' : 'group-hover:text-slate-200'}`} />
            {!collapsed && <span className="whitespace-nowrap">{label}</span>}
          </button>
        })}
      </nav>

      </div>
      <div className="mt-auto shrink-0 border-t border-nexus-subtle pt-3">
        <div className={`mb-3 rounded-xl border border-nexus-subtle bg-nexus-panel p-3 ${collapsed ? 'flex justify-center p-2' : ''}`}>
          <BackendStatusIndicator {...backendHealth} announce={false} labelClassName={collapsed ? 'hidden' : 'inline'} />
        </div>
        <button
          type="button"
          onClick={onToggle}
          className="flex h-10 w-full items-center justify-center gap-2 rounded-xl text-xs text-slate-500 transition-colors hover:bg-white/[0.04] hover:text-slate-200"
          aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
        >
          {collapsed ? <PanelLeftOpen size={17} /> : <><PanelLeftClose size={17} /><span>Collapse sidebar</span></>}
        </button>
      </div>
    </motion.aside>
  )
}
