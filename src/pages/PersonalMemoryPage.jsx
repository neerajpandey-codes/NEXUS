import { BrainCircuit } from 'lucide-react'
import { useAuth } from '../context/AuthContext.js'
import PersonalMemoryManager from '../components/settings/PersonalMemoryManager.jsx'

export default function PersonalMemoryPage() {
  const auth = useAuth()
  return <div className="mx-auto w-full max-w-4xl pb-10">
    <header className="mb-5">
      <p className="flex items-center gap-2 text-[10px] font-medium uppercase tracking-[0.18em] text-nexus-cyan/75"><BrainCircuit size={14} />Your information, by choice</p>
      <h2 className="mt-2 text-2xl font-semibold tracking-tight text-white">Personal Memory</h2>
      <p className="mt-2 max-w-2xl text-xs leading-5 text-nexus-muted">Review and manage the information you explicitly save to this account.</p>
    </header>
    <section className="rounded-2xl border border-nexus-border bg-nexus-panel/75 p-4 shadow-glass backdrop-blur-xl sm:p-5">
      <PersonalMemoryManager key={auth.userId ?? 'signed-out'} userId={auth.userId} authenticated={auth.isAuthenticated} authLoading={auth.isLoading} />
    </section>
  </div>
}
