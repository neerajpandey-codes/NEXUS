import { useState } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { X } from 'lucide-react'
import Sidebar from './Sidebar.jsx'
import Topbar from './Topbar.jsx'
import MobileNav from './MobileNav.jsx'
import { pageTransition } from '../../lib/motion.js'
import useSettingsPreferences from '../../hooks/useSettingsPreferences.js'
import useBackendHealth from '../../hooks/useBackendHealth.js'
import { accountNavigationItem, primaryNavigationItems, secondaryNavigationItems } from './navigation.js'
import { useModalFocus } from '../../hooks/useModalFocus.js'

export default function AppLayout({ activePage, onNavigate, children }) {
  const [preferences] = useSettingsPreferences()
  const backendHealth = useBackendHealth()
  const [collapsed, setCollapsed] = useState(false)
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false)
  const mobileMenuRef = useModalFocus({ active: mobileMenuOpen, onEscape: () => setMobileMenuOpen(false) })
  const AccountIcon = accountNavigationItem.icon

  const navigate = (page) => {
    onNavigate(page)
    setMobileMenuOpen(false)
  }

  return (
    <div data-appearance={preferences.appearance} data-compact={preferences.general.compact} style={{ '--nexus-sidebar-width': collapsed ? '64px' : '232px' }} className="nexus-app relative flex h-dvh min-h-[480px] overflow-hidden bg-nexus-background text-nexus-text">
      <Sidebar activePage={activePage === 'Account' ? 'Settings' : activePage} onNavigate={navigate} backendHealth={backendHealth} collapsed={collapsed} onToggle={() => setCollapsed((value) => !value)} />
      <div className="relative z-10 flex min-w-0 flex-1 flex-col">
        <Topbar activePage={activePage} onNavigate={navigate} backendHealth={backendHealth} mobileMenuOpen={mobileMenuOpen} onToggleSidebar={() => setMobileMenuOpen((value) => !value)} />
        <main tabIndex={-1} data-modal-focus-fallback className={activePage === 'AI Assistant' ? 'relative min-h-0 min-w-0 flex-1 overflow-hidden' : 'relative min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-y-contain px-4 pb-[calc(7rem+env(safe-area-inset-bottom))] pt-7 sm:px-7 sm:pb-24 sm:pt-8 md:pb-10'}>
          <AnimatePresence mode="wait">
            <motion.div key={activePage} initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -5 }} transition={pageTransition} className={activePage === 'AI Assistant' ? 'h-full w-full' : 'mx-auto w-full max-w-[1240px]'}>
              {children}
            </motion.div>
          </AnimatePresence>
        </main>
      </div>
      <MobileNav activePage={activePage} onNavigate={navigate} onOpenMenu={() => setMobileMenuOpen(true)} />
      <AnimatePresence>
        {mobileMenuOpen && (
          <>
            <motion.div aria-hidden="true" data-modal-backdrop className="fixed inset-0 z-40 bg-black/60 md:hidden" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onClick={() => setMobileMenuOpen(false)} />
            <motion.aside ref={mobileMenuRef} role="dialog" aria-modal="true" aria-label="Mobile navigation" tabIndex={-1} initial={{ x: -280 }} animate={{ x: 0 }} exit={{ x: -280 }} transition={{ type: 'spring', stiffness: 320, damping: 32 }} className="fixed inset-y-0 left-0 z-50 flex w-[min(240px,calc(100vw-2rem))] flex-col border-r border-nexus-border bg-nexus-sidebar p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] shadow-2xl md:hidden">
              <div className="mb-10 flex items-center gap-3"><div className="grid h-10 w-10 place-items-center rounded-xl border border-nexus-subtle bg-nexus-elevated text-slate-200"><span className="text-lg">✳</span></div><div><div className="text-sm font-semibold tracking-[0.2em]">NEXUS</div><div className="text-[9px] uppercase tracking-[0.18em] text-nexus-muted">Personal AI Assistant</div></div></div>
              <div className="mb-3 flex justify-end"><button type="button" onClick={() => setMobileMenuOpen(false)} aria-label="Close navigation" className="grid min-h-10 min-w-10 place-items-center rounded-lg text-slate-400 hover:bg-white/[0.06] hover:text-white"><X size={17} aria-hidden="true" /></button></div>
              <nav aria-label="Mobile menu" className="space-y-1 overflow-y-auto">
                {primaryNavigationItems.map(({ label, icon: Icon }) => <button key={label} type="button" onClick={() => navigate(label)} aria-current={activePage === label ? 'page' : undefined} className={`flex min-h-11 w-full items-center gap-3 rounded-lg px-3 py-3 text-left text-sm ${activePage === label ? 'border border-nexus-cyan/35 bg-nexus-cyan/[0.13] font-semibold text-white' : 'border border-transparent text-nexus-muted hover:bg-white/5'}`}><Icon aria-hidden="true" size={16} />{label}</button>)}
                <p className="px-3 pb-1 pt-4 text-[9px] font-medium uppercase tracking-[0.16em] text-slate-600">More tools</p>
                {secondaryNavigationItems.map(({ label, icon: Icon }) => <button key={label} type="button" onClick={() => navigate(label)} aria-current={activePage === label ? 'page' : undefined} className={`flex min-h-11 w-full items-center gap-3 rounded-lg px-3 py-3 text-left text-sm ${activePage === label ? 'border border-nexus-cyan/35 bg-nexus-cyan/[0.13] font-semibold text-white' : 'border border-transparent text-nexus-muted hover:bg-white/5'}`}><Icon aria-hidden="true" size={16} />{label}</button>)}
                <button type="button" onClick={() => navigate(accountNavigationItem.label)} aria-current={activePage === accountNavigationItem.label ? 'page' : undefined} className={`mt-3 flex min-h-11 w-full items-center gap-3 rounded-lg border-t border-nexus-subtle px-3 py-3 text-left text-sm ${activePage === accountNavigationItem.label ? 'text-white' : 'text-nexus-muted hover:bg-white/5'}`}><AccountIcon aria-hidden="true" size={16} />Account and sign-in</button>
              </nav>
            </motion.aside>
          </>
        )}
      </AnimatePresence>
    </div>
  )
}
