import { useEffect, useRef, useState } from 'react'
import { Bell, ChevronDown, Command, Search } from 'lucide-react'
import BackendStatusIndicator from '../ui/BackendStatusIndicator.jsx'
import { navigationItems } from './navigation.js'
import { useAuth } from '../../context/AuthContext.js'
import useTaskReminders from '../../hooks/useTaskReminders.js'
import { formatDueRelative, reminderUrgency } from '../../lib/taskReminders.js'

const pages = navigationItems.map(({ label }) => label)

export default function Topbar({ activePage, onToggleSidebar, onNavigate, mobileMenuOpen, backendHealth }) {
  const { user, userId, isAnonymous, isAuthenticated, isLoading: authLoading } = useAuth()
  const { reminders, enabled: remindersEnabled } = useTaskReminders({ userId, isAuthenticated, authLoading })
  const [query, setQuery] = useState('')
  const [menu, setMenu] = useState(null)
  const searchRef = useRef(null)
  const matches = pages.filter((page) => page.toLowerCase().includes(query.trim().toLowerCase()))
  const accountLabel = authLoading ? 'Checking session...' : isAnonymous ? 'Guest session' : user?.email || (isAuthenticated ? 'NEXUS account' : 'Local workspace')
  const accountInitials = authLoading ? '··' : isAnonymous ? 'GU' : user?.email?.slice(0, 2).toUpperCase() || 'NX'

  useEffect(() => {
    const handleShortcut = (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k' && searchRef.current?.offsetParent) {
        event.preventDefault()
        searchRef.current?.focus()
      }
      if (event.key === 'Escape') setMenu(null)
    }
    window.addEventListener('keydown', handleShortcut)
    return () => window.removeEventListener('keydown', handleShortcut)
  }, [])

  const goToPage = (page) => {
    onNavigate(page)
    setQuery('')
    searchRef.current?.blur()
  }

  return (
    <header className="relative z-10 flex h-12 shrink-0 items-center justify-between gap-2 border-b border-nexus-subtle bg-nexus-topbar/95 px-3 backdrop-blur-xl sm:gap-4 sm:px-6">
      <div className="flex min-w-0 items-center gap-3">
        <button type="button" onClick={onToggleSidebar} aria-expanded={mobileMenuOpen} className="grid h-10 w-10 shrink-0 place-items-center rounded-lg border border-nexus-subtle text-nexus-muted transition hover:bg-white/[0.05] hover:text-white sm:h-11 sm:w-11 md:hidden" aria-label={mobileMenuOpen ? 'Close navigation' : 'Open navigation'}><Command size={17} /></button>
        <div className="min-w-0"><div className="hidden items-center gap-2 text-[11px] text-slate-600 sm:flex"><span>NEXUS</span><span>/</span><span className="text-slate-400">Personal assistant</span></div><h1 className="truncate text-[15px] font-semibold tracking-tight text-nexus-text sm:mt-0.5">{activePage}</h1></div>
      </div>

      <div className="flex shrink-0 items-center gap-1 sm:gap-2 lg:gap-3">
        <label className="relative hidden h-8 w-52 items-center gap-2 rounded-lg border border-nexus-subtle bg-nexus-input px-3 text-nexus-muted transition focus-within:border-nexus-cyan/45 lg:flex">
          <Search size={15} />
          <input ref={searchRef} aria-label="Search pages" value={query} onChange={(event) => setQuery(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter' && matches[0]) goToPage(matches[0]) }} placeholder="Search pages..." className="w-full bg-transparent text-xs text-nexus-text outline-none placeholder:text-slate-600" />
          <kbd className="shrink-0 rounded border border-nexus-subtle px-1.5 py-0.5 text-[9px] text-slate-600">Ctrl K</kbd>
          {query.trim() && <div role="listbox" aria-label="Matching pages" className="absolute left-0 right-0 top-11 z-50 overflow-hidden rounded-xl border border-nexus-border bg-nexus-elevated p-1 shadow-2xl">{matches.length ? matches.map((page) => <button key={page} type="button" role="option" aria-selected={page === activePage} onClick={() => goToPage(page)} className="block min-h-10 w-full rounded-lg px-3 text-left text-xs text-slate-300 hover:bg-white/[0.06]">{page}</button>) : <p className="px-3 py-2 text-xs text-slate-500">No matching pages.</p>}</div>}
        </label>

        <BackendStatusIndicator {...backendHealth} labelClassName="hidden max-w-[4.25rem] truncate sm:inline sm:max-w-none" />

        <div className="relative">
          <button type="button" aria-label={reminders.length ? `Notifications, ${reminders.length} task reminders` : 'Notifications'} aria-expanded={menu === 'notifications'} onClick={() => setMenu(menu === 'notifications' ? null : 'notifications')} className="relative grid h-10 w-10 place-items-center rounded-lg border border-nexus-subtle text-nexus-muted transition hover:border-nexus-border hover:bg-white/[0.05] hover:text-white sm:h-11 sm:w-11"><Bell size={17} />{reminders.length > 0 && <span aria-hidden="true" className="absolute -right-1 -top-1 grid min-h-4 min-w-4 place-items-center rounded-full bg-rose-400 px-1 text-[9px] font-semibold text-black">{reminders.length > 9 ? '9+' : reminders.length}</span>}</button>
          {menu === 'notifications' && <div role="status" aria-label="Task reminders" className="absolute right-0 top-12 z-50 w-72 rounded-xl border border-nexus-border bg-nexus-elevated p-4 shadow-2xl">
            <p className="text-xs font-medium text-slate-200">Task reminders</p>
            {!isAuthenticated ? <p className="mt-2 text-[11px] leading-5 text-slate-500">Sign in or continue as a guest to see task reminders.</p>
              : !remindersEnabled ? <p className="mt-2 text-[11px] leading-5 text-slate-500">Reminders are turned off in Settings.</p>
              : reminders.length === 0 ? <p className="mt-2 text-[11px] leading-5 text-slate-500">You’re all caught up. No tasks are due within your reminder window.</p>
              : <ul className="mt-2 divide-y divide-nexus-subtle">{reminders.slice(0, 8).map((task) => <li key={task.id}><button type="button" onClick={() => { setMenu(null); goToPage('My Tasks') }} className="block w-full py-2 text-left hover:bg-white/[0.03]"><span className="block truncate text-[11px] font-medium text-slate-200">{task.title}</span><span className={`mt-0.5 block text-[10px] ${reminderUrgency(task) === 'overdue' ? 'text-rose-300' : 'text-slate-500'}`}>{formatDueRelative(task)}</span></button></li>)}</ul>}
            {reminders.length > 8 && <p className="mt-2 text-[10px] text-slate-600">And {reminders.length - 8} more in My Tasks.</p>}
          </div>}
        </div>

        <div className="mx-0.5 hidden h-7 w-px bg-white/[0.08] sm:block" />
        <div className="relative">
          <button type="button" onClick={() => setMenu(menu === 'profile' ? null : 'profile')} aria-expanded={menu === 'profile'} className="flex min-h-10 items-center gap-2 rounded-lg py-1 pl-1 pr-1.5 transition hover:bg-white/[0.04] sm:min-h-11" aria-label="User profile menu">
            <span aria-hidden="true" className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-nexus-cyan/15 text-[10px] font-semibold text-nexus-cyan ring-1 ring-nexus-cyan/35">{accountInitials}</span>
            <span className="hidden max-w-56 text-left sm:block" title={accountLabel}><span className="block truncate text-xs font-medium text-slate-200">{accountLabel}</span><span className="mt-0.5 block text-[10px] text-slate-500">{authLoading ? 'Restoring session' : isAnonymous ? 'Guest mode' : isAuthenticated ? 'Signed in' : 'Not signed in'}</span></span><ChevronDown size={14} className="hidden text-slate-500 sm:block" />
          </button>
          {menu === 'profile' && <div role="menu" aria-label="Profile menu" className="absolute right-0 top-12 z-50 w-56 rounded-xl border border-nexus-border bg-nexus-elevated p-2 shadow-2xl"><p className="break-all px-3 py-2 text-[11px] text-slate-500">{authLoading ? 'Restoring authentication session' : isAnonymous ? 'Guest session active' : isAuthenticated ? accountLabel : 'No account session'}</p><button type="button" role="menuitem" onClick={() => { setMenu(null); goToPage('Account') }} className="min-h-10 w-full rounded-lg px-3 text-left text-xs text-slate-200 hover:bg-white/[0.06]">Account and sign-in</button><button type="button" role="menuitem" onClick={() => { setMenu(null); goToPage('Settings') }} className="min-h-10 w-full rounded-lg px-3 text-left text-xs text-slate-200 hover:bg-white/[0.06]">Open settings</button></div>}
        </div>
      </div>
    </header>
  )
}
