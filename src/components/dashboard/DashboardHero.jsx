import { motion } from 'framer-motion'
import { BrainCircuit, FileText, ListTodo, WandSparkles } from 'lucide-react'
import { useAuth } from '../../context/AuthContext.js'
import PromptInput from './PromptInput.jsx'
import DashboardOverview from './DashboardOverview.jsx'
import TaskAgenda from './TaskAgenda.jsx'

const quickActions = [
  { label: 'My Tasks', icon: ListTodo },
  { label: 'Personal Memory', icon: BrainCircuit },
  { label: 'PDF Tools', icon: FileText },
  { label: 'Image Studio', icon: WandSparkles },
]

function greetingFor(date) {
  const hour = date.getHours()
  if (hour < 12) return 'Good morning'
  if (hour < 17) return 'Good afternoon'
  return 'Good evening'
}

export default function DashboardHero({ onNavigate, onPromptLaunch }) {
  const auth = useAuth()
  const now = new Date()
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
            {greetingFor(now)}. What should we get done?
          </h2>
          <p className="mt-2 max-w-2xl text-[15px] leading-6 text-nexus-muted">
            Ask a question, plan your day, or hand NEXUS a task — it will show a preview and wait for your confirmation before changing anything.
          </p>
        </motion.div>

        <div className="mt-6 max-w-3xl">
          <PromptInput onSubmit={submitPrompt} disabled={auth.isLoading || !auth.isAuthenticated} />
          {!auth.isLoading && !auth.isAuthenticated && (
            <p className="mt-3 text-[13px] text-slate-500">Sign in or continue as a guest from Account to start a private conversation.</p>
          )}
        </div>

        <div className="mt-5 flex flex-wrap gap-2">
          {quickActions.map(({ label, icon: Icon }) => (
            <button
              key={label}
              type="button"
              onClick={() => onNavigate(label)}
              className="inline-flex min-h-10 items-center gap-2 rounded-full border border-nexus-subtle bg-nexus-panel px-4 text-[13px] font-medium text-slate-300 transition hover:border-nexus-border hover:bg-nexus-hover hover:text-white"
            >
              <Icon size={15} aria-hidden="true" className="text-nexus-cyan" />
              {label}
            </button>
          ))}
        </div>
      </section>
      <TaskAgenda key={auth.userId ?? 'signed-out'} userId={auth.isAuthenticated ? auth.userId : null} authLoading={auth.isLoading} compact onNavigate={onNavigate} />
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
