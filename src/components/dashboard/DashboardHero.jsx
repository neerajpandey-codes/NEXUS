import { useEffect, useState } from 'react'
import { motion } from 'framer-motion'
import { BrainCircuit, FileText, GraduationCap, ListTodo, MessageSquareText } from 'lucide-react'
import { useAuth } from '../../context/AuthContext.js'
import PromptInput from './PromptInput.jsx'
import DashboardOverview from './DashboardOverview.jsx'
import TaskAgenda from './TaskAgenda.jsx'
import WeeklyTeacherReport from './WeeklyTeacherReport.jsx'
import { fetchUserTasks } from '../../lib/api.js'
import { readSettingsPreferences } from '../../lib/settingsStorage.js'

const quickActions = [
  { label: 'My Tasks', icon: ListTodo },
  { label: 'Study Session', icon: GraduationCap },
  { label: 'Personal Memory', icon: BrainCircuit },
  { label: 'PDF Tools', icon: FileText },
  { label: 'AI Assistant', icon: MessageSquareText },
]

function greetingFor(date) {
  const hour = date.getHours()
  if (hour < 12) return 'Good morning'
  if (hour < 17) return 'Good afternoon'
  return 'Good evening'
}

function nextOpenTask(tasks, now) {
  const open = (tasks ?? []).filter((task) => task.status !== 'completed')
  const dated = open.filter((task) => task.dueAt).sort((a, b) => new Date(a.dueAt) - new Date(b.dueAt))
  const overdue = dated.filter((task) => new Date(task.dueAt) < now)
  return overdue[0] ?? dated[0] ?? open[0] ?? null
}

export default function DashboardHero({ onNavigate, onPromptLaunch }) {
  const auth = useAuth()
  const preferences = readSettingsPreferences(auth.isAuthenticated ? auth.userId : null)
  const [nextTask, setNextTask] = useState(null)
  const now = new Date()
  const metadata = auth.user?.user_metadata ?? {}
  const fullName = typeof metadata.full_name === 'string' && metadata.full_name.trim()
    ? metadata.full_name.trim()
    : typeof metadata.name === 'string' && metadata.name.trim() ? metadata.name.trim() : ''
  const firstName = fullName.split(/\s+/)[0] ?? ''
  const personalization = preferences.personalization ?? {}
  const inFocusHours = Number.isInteger(personalization.focusStartHour)
    && now.getHours() >= personalization.focusStartHour
    && now.getHours() < personalization.focusEndHour
  const tip = personalization.language === 'hinglish'
    ? (inFocusHours
      ? 'Ye tumhare focus hours hain — pehla task abhi nipta lo, main plan bana deta hu.'
      : 'Focus hours ke bahar ho; kal ka plan abhi bana lo, subah seedha shuru karna.')
    : (inFocusHours
      ? 'You are in your preferred focus hours — a good time to clear the next task.'
      : 'Outside your focus hours — plan tomorrow now so you can start straight away.')

  useEffect(() => {
    if (auth.isLoading || !auth.isAuthenticated) { setNextTask(null); return undefined }
    const controller = new AbortController()
    fetchUserTasks({ signal: controller.signal })
      .then((tasks) => { if (!controller.signal.aborted) setNextTask(nextOpenTask(tasks, new Date())) })
      .catch(() => { if (!controller.signal.aborted) setNextTask(null) })
    return () => controller.abort()
  }, [auth.isLoading, auth.isAuthenticated, auth.userId])
  const dateLabel = now.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })

  const submitPrompt = (prompt) => {
    if (onPromptLaunch) {
      onPromptLaunch(prompt)
      return
    }
    onNavigate('AI Assistant')
  }

  return (
    <>
      <section className="mx-auto w-full max-w-6xl pb-8 pt-2 sm:pt-4">
        <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.35 }}>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-nexus-muted">
            <span>{dateLabel}</span>
            <span aria-hidden="true" className="h-1 w-1 rounded-full bg-slate-600" />
            <span className="inline-flex items-center gap-1.5">
              <span className={`h-1.5 w-1.5 rounded-full ${auth.isLoading ? 'bg-amber-300' : 'bg-emerald-400'}`} />
              {auth.isLoading ? 'Restoring your workspace' : 'Assistant ready'}
            </span>
          </div>
          <h2 className="mt-3 text-[28px] font-semibold leading-tight tracking-tight text-white sm:text-[34px]">
            {greetingFor(now)}{firstName ? `, ${firstName}` : ''}. What should we get done?
          </h2>
          <p className="mt-2 max-w-2xl text-[15px] leading-6 text-nexus-muted">
            Ask a question, plan your day, or hand NEXUS a task — it will show a preview and wait for your confirmation before changing anything.
          </p>
          {auth.isAuthenticated && (
            <p className="mt-3 max-w-2xl text-[13px] leading-5 text-slate-400">
              {nextTask
                ? <>Next up: <span className="font-medium text-slate-200">{nextTask.title}</span>{nextTask.dueAt ? ` — ${new Date(nextTask.dueAt).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}` : ''}. </>
                : 'No open tasks right now. '}
              {tip}
            </p>
          )}
        </motion.div>

        <div className="mt-6 max-w-3xl">
          <PromptInput onSubmit={submitPrompt} disabled={auth.isLoading || !auth.isAuthenticated} />
          {!auth.isLoading && !auth.isAuthenticated && (
            <p className="mt-3 text-[13px] text-slate-500">Sign in or continue as a guest from Account to start a private conversation.</p>
          )}
        </div>

        <div className="mt-5 flex flex-wrap gap-2">
          {quickActions.map(({ label, icon: Icon }) => (
            // Study Session is the main feature: accent it above the rest
            <button
              key={label}
              type="button"
              onClick={() => onNavigate(label)}
              className={`inline-flex min-h-10 items-center gap-2 rounded-full border px-4 text-[13px] font-medium transition ${label === 'Study Session' ? 'border-nexus-cyan/45 bg-nexus-cyan/[0.14] text-white shadow-[0_6px_20px_rgb(var(--nexus-cyan)/0.14)] hover:bg-nexus-cyan/[0.2]' : 'border-nexus-subtle bg-nexus-panel text-slate-200 hover:border-nexus-border hover:bg-nexus-hover hover:text-white'}`}
            >
              <Icon size={15} aria-hidden="true" className="text-nexus-cyan" />
              {label}
            </button>
          ))}
        </div>
      </section>
      <TaskAgenda key={auth.userId ?? 'signed-out'} userId={auth.isAuthenticated ? auth.userId : null} authLoading={auth.isLoading} compact onNavigate={onNavigate} />
      <WeeklyTeacherReport key={`weekly-${auth.userId ?? 'signed-out'}`} userId={auth.isAuthenticated ? auth.userId : null} authLoading={auth.isLoading} onNavigate={onNavigate} />
      <DashboardOverview
        userId={auth.isAuthenticated ? auth.userId : null}
        authLoading={auth.isLoading}
        onNavigate={onNavigate}
        onOpenConversation={(conversationId) => onPromptLaunch
          ? onPromptLaunch(null, conversationId)
          : onNavigate('AI Assistant')}
      />
    </>
  )
}
