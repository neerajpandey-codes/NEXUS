import { useEffect, useRef, useState } from 'react'
import AppLayout from './components/layout/AppLayout.jsx'
import WorkspacePlaceholder from './components/layout/WorkspacePlaceholder.jsx'
import DashboardHero from './components/dashboard/DashboardHero.jsx'
import ChatPage from './components/chat/ChatPage.jsx'
import ModelsPage from './pages/ModelsPage.jsx'
import AnalyticsPage from './pages/AnalyticsPage.jsx'
import SettingsPage from './pages/SettingsPage.jsx'
import ImageStudioPage from './pages/ImageStudioPage.jsx'
import AuthPage from './pages/AuthPage.jsx'
import CodingAssistantPage from './pages/CodingAssistantPage.jsx'
import PresentationGeneratorPage from './pages/PresentationGeneratorPage.jsx'
import TasksPage from './pages/TasksPage.jsx'
import PersonalMemoryPage from './pages/PersonalMemoryPage.jsx'
import PdfToolsPage from './pages/PdfToolsPage.jsx'
import { SettingsPreferencesProvider } from './hooks/useSettingsPreferences.js'
import { useAuth } from './context/AuthContext.js'
import { openDashboardPrompt } from './lib/dashboardWorkspace.js'

function initialPageFromUrl() {
  // Phase 4B push deep link: /?page=tasks opens My Tasks directly.
  try {
    const page = new URLSearchParams(window.location.search).get('page')
    if (page === 'tasks') {
      window.history.replaceState(null, '', window.location.pathname)
      return 'My Tasks'
    }
  } catch { /* default page below */ }
  return 'Dashboard'
}

export default function App() {
  const auth = useAuth()
  const [activePage, setActivePage] = useState(initialPageFromUrl)
  const [imageStudioState, setImageStudioState] = useState({ ownerUserId: null, status: 'idle', result: null, error: '' })
  const [chatLaunchRequest, setChatLaunchRequest] = useState(null)
  const [dismissedLinkMessage, setDismissedLinkMessage] = useState('')
  const [dismissedEmailLinkMessage, setDismissedEmailLinkMessage] = useState('')
  const previousUserId = useRef(auth.userId)
  const linkResult = auth.googleGuestLinkResult
  const emailLinkResult = auth.emailGuestLinkResult

  useEffect(() => {
    if (auth.emailGuestLinkResult?.verified) setActivePage('Account')
  }, [auth.emailGuestLinkResult?.verified])

  // Phase 4B: notification click in an already-open tab focuses it and
  // asks the app to navigate (service worker postMessage).
  useEffect(() => {
    if (typeof navigator === 'undefined' || !navigator.serviceWorker) return undefined
    const onMessage = (event) => {
      if (event.data?.type === 'nexus-navigate' && event.data.page === 'My Tasks') {
        setActivePage('My Tasks')
      }
    }
    navigator.serviceWorker.addEventListener('message', onMessage)
    return () => navigator.serviceWorker.removeEventListener('message', onMessage)
  }, [])

  useEffect(() => {
    if (auth.isPasswordRecovery) setActivePage('Account')
  }, [auth.isPasswordRecovery])

  useEffect(() => {
    if (previousUserId.current === auth.userId) return
    previousUserId.current = auth.userId
    setChatLaunchRequest(null)
    setImageStudioState({ ownerUserId: auth.userId, status: 'idle', result: null, error: '' })
  }, [auth.userId])

  const launchDashboardChat = (prompt, conversationId = null) => {
    if (typeof prompt === 'string' && prompt.trim()) {
      openDashboardPrompt(prompt, {
        navigate: setActivePage,
        setLaunchRequest: setChatLaunchRequest,
        ownerUserId: auth.userId,
      })
      return
    }
    setChatLaunchRequest({
      id: globalThis.crypto?.randomUUID?.() ?? `conversation-${Date.now()}`,
      conversationId,
      ownerUserId: auth.userId,
    })
    setActivePage('AI Assistant')
  }

  const consumeChatLaunch = (requestId) => {
    setChatLaunchRequest((current) => current?.id === requestId ? null : current)
  }

  const visibleImageStudioState = imageStudioState.ownerUserId === auth.userId
    ? imageStudioState
    : { ownerUserId: auth.userId, status: 'idle', result: null, error: '' }

  return (
    <SettingsPreferencesProvider>
      {linkResult?.message && dismissedLinkMessage !== linkResult.message && <div
        role={linkResult.success ? 'status' : 'alert'}
        aria-live={linkResult.success ? 'polite' : 'assertive'}
        className={`fixed inset-x-3 top-3 z-[100] mx-auto flex max-w-xl items-start justify-between gap-4 rounded-xl border px-4 py-3 text-sm shadow-xl backdrop-blur-xl sm:inset-x-auto sm:right-6 sm:top-5 ${linkResult.success ? 'border-emerald-300/20 bg-[#0d1919]/95 text-emerald-100' : 'border-rose-300/20 bg-[#1b1018]/95 text-rose-100'}`}
      >
        <span>{linkResult.message}</span>
        <button type="button" onClick={() => setDismissedLinkMessage(linkResult.message)} className="shrink-0 text-xs opacity-75 hover:opacity-100">Dismiss</button>
      </div>}
      {emailLinkResult?.message && dismissedEmailLinkMessage !== emailLinkResult.message && <div
        role={emailLinkResult.success ? 'status' : 'alert'}
        aria-live={emailLinkResult.success ? 'polite' : 'assertive'}
        className={`fixed inset-x-3 top-20 z-[100] mx-auto flex max-w-xl items-start justify-between gap-4 rounded-xl border px-4 py-3 text-sm shadow-xl backdrop-blur-xl sm:inset-x-auto sm:right-6 sm:top-20 ${emailLinkResult.success ? 'border-emerald-300/20 bg-[#0d1919]/95 text-emerald-100' : 'border-rose-300/20 bg-[#1b1018]/95 text-rose-100'}`}
      >
        <span>{emailLinkResult.message}</span>
        <button type="button" onClick={() => setDismissedEmailLinkMessage(emailLinkResult.message)} className="shrink-0 text-xs opacity-75 hover:opacity-100">Dismiss</button>
      </div>}
      <AppLayout activePage={activePage} onNavigate={setActivePage}>
        {activePage === 'Dashboard' ? <DashboardHero onNavigate={setActivePage} onPromptLaunch={launchDashboardChat} />
          : activePage === 'AI Assistant' || activePage === 'AI Chat' ? <ChatPage launchRequest={chatLaunchRequest} onLaunchConsumed={consumeChatLaunch} onNavigate={setActivePage} />
            : activePage === 'My Tasks' ? <TasksPage onNavigate={setActivePage} />
              : activePage === 'Personal Memory' ? <PersonalMemoryPage />
                : activePage === 'PDF Tools' ? <PdfToolsPage onNavigate={setActivePage} />
            : activePage === 'Image Studio' ? <ImageStudioPage
              studioState={visibleImageStudioState}
              onStudioStateChange={(updates) => setImageStudioState((current) => ({
                ...(current.ownerUserId === auth.userId ? current : { status: 'idle', result: null, error: '' }),
                ...updates,
                ownerUserId: auth.userId,
              }))}
            />
            : activePage === 'Coding Assistant' ? <CodingAssistantPage key={auth.userId} onNavigate={setActivePage} />
              : activePage === 'Presentations' ? <PresentationGeneratorPage key={auth.userId} onNavigate={setActivePage} />
                : activePage === 'Models' ? <ModelsPage />
              : activePage === 'Analytics' ? <AnalyticsPage />
                : activePage === 'Settings' ? <SettingsPage onNavigate={setActivePage} />
                  : activePage === 'Account' ? <AuthPage onNavigate={setActivePage} />
                  : <WorkspacePlaceholder page={activePage} />}
      </AppLayout>
    </SettingsPreferencesProvider>
  )
}
