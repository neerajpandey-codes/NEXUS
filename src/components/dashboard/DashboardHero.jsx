import { motion } from 'framer-motion'
import { useAuth } from '../../context/AuthContext.js'
import AIOrb from './AIOrb.jsx'
import PromptInput from './PromptInput.jsx'
import DashboardOverview from './DashboardOverview.jsx'
import TaskAgenda from './TaskAgenda.jsx'

export default function DashboardHero({ onNavigate, onPromptLaunch }) {
  const auth = useAuth()

  const submitPrompt = (prompt) => {
    if (onPromptLaunch) {
      onPromptLaunch(prompt)
      return
    }
    onNavigate('AI Assistant')
  }

  return (
    <>
      <section className="mx-auto grid min-h-[calc(100dvh-145px)] w-full max-w-5xl grid-cols-1 items-center gap-2 py-5 text-center sm:py-8 lg:grid-cols-2 lg:gap-8 lg:py-10 lg:text-left">
        <div data-space-planet-anchor className="order-1 mx-auto flex h-[300px] w-full max-w-[360px] items-center justify-center lg:order-2 lg:h-[360px] lg:max-w-[360px]">
          <AIOrb state="idle" />
        </div>
        <div className="order-2 flex w-full min-w-0 flex-col items-center lg:order-1 lg:items-start">
          <motion.div initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.45 }} className="mb-2 flex items-center gap-2 rounded-full border border-nexus-cyan/15 bg-nexus-cyan/[0.045] px-3 py-1.5 text-[10px] uppercase tracking-[0.17em] text-nexus-cyan/80">
            <span className={`h-1.5 w-1.5 rounded-full ${auth.isLoading ? 'bg-amber-300' : 'bg-emerald-400'}`} />
            {auth.isLoading ? 'Restoring your workspace' : 'Your personal AI execution assistant'}
          </motion.div>
          <motion.div layout className="relative z-10 w-full">
            <h2 className="text-[clamp(1.75rem,7vw,2.625rem)] font-semibold tracking-tight text-white lg:text-[42px]">Your Intelligence, Amplified.</h2>
            <p className="mx-auto mt-3 max-w-xl text-sm leading-6 text-nexus-muted sm:text-[15px] lg:mx-0">
              Keep your tasks and saved information organised, then work with NEXUS through chat and your document tools.
            </p>
            <div className="mx-auto mt-7 w-full max-w-2xl text-left lg:mx-0">
              <PromptInput onSubmit={submitPrompt} disabled={auth.isLoading || !auth.isAuthenticated} />
              {!auth.isLoading && !auth.isAuthenticated && <p className="mt-3 text-center text-[10px] text-slate-500">Sign in or continue as a guest from Account to start a private conversation.</p>}
            </div>
          </motion.div>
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
