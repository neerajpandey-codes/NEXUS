import { motion } from 'framer-motion'
import { useAuth } from '../../context/AuthContext.js'
import AIOrb from './AIOrb.jsx'
import PromptInput from './PromptInput.jsx'
import DashboardOverview from './DashboardOverview.jsx'

export default function DashboardHero({ onNavigate, onPromptLaunch }) {
  const auth = useAuth()

  const submitPrompt = (prompt) => {
    if (onPromptLaunch) {
      onPromptLaunch(prompt)
      return
    }
    onNavigate('AI Chat')
  }

  return (
    <>
      <section className="mx-auto flex min-h-[calc(100dvh-145px)] w-full max-w-4xl flex-col items-center justify-center py-6 text-center sm:py-10">
        <motion.div initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.45 }} className="mb-2 flex items-center gap-2 rounded-full border border-nexus-cyan/15 bg-nexus-cyan/[0.045] px-3 py-1.5 text-[10px] uppercase tracking-[0.17em] text-nexus-cyan/80">
          <span className={`h-1.5 w-1.5 rounded-full ${auth.isLoading ? 'bg-amber-300' : 'bg-emerald-400'}`} />
          {auth.isLoading ? 'Restoring your workspace' : 'Your AI workspace'}
        </motion.div>
        <div className="relative z-0 -my-1 sm:my-0"><AIOrb state="idle" /></div>
        <motion.div layout className="relative z-10 -mt-1 w-full">
          <h2 className="text-[clamp(1.75rem,7vw,2.625rem)] font-semibold tracking-tight text-white lg:text-[42px]">Your Intelligence, Amplified.</h2>
          <p className="mx-auto mt-3 max-w-xl text-sm leading-6 text-nexus-muted sm:text-[15px]">
            NEXUS brings your ideas, knowledge, and AI tools together in one intelligent workspace.
          </p>
          <div className="mx-auto mt-7 w-full max-w-2xl text-left">
            <PromptInput onSubmit={submitPrompt} disabled={auth.isLoading || !auth.isAuthenticated} />
            {!auth.isLoading && !auth.isAuthenticated && <p className="mt-3 text-center text-[10px] text-slate-500">Sign in or continue as a guest from Account to start a private chat.</p>}
          </div>
        </motion.div>
      </section>
      <DashboardOverview
        userId={auth.isAuthenticated ? auth.userId : null}
        authLoading={auth.isLoading}
        onNavigate={onNavigate}
        onOpenConversation={(conversationId) => onPromptLaunch
          ? onPromptLaunch(null, conversationId)
          : onNavigate('AI Chat')}
      />
    </>
  )
}
