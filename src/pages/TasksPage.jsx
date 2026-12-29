import { CheckSquare } from 'lucide-react'
import { useAuth } from '../context/AuthContext.js'
import TaskAgenda from '../components/dashboard/TaskAgenda.jsx'

export default function TasksPage({ onNavigate, onStartStudy }) {
  const auth = useAuth()
  return <div className="mx-auto w-full max-w-4xl pb-10">
    <header className="mb-5">
      <p className="flex items-center gap-2 text-[10px] font-medium uppercase tracking-[0.18em] text-nexus-cyan/75"><CheckSquare size={13} />Personal execution</p>
      <h2 className="mt-2 text-2xl font-semibold tracking-tight text-white">My Tasks</h2>
      <p className="mt-2 max-w-2xl text-xs leading-5 text-nexus-muted">A private list of what is due, what is next, and what you have finished.</p>
    </header>
    <TaskAgenda key={auth.userId ?? 'signed-out'} userId={auth.isAuthenticated ? auth.userId : null} authLoading={auth.isLoading} onNavigate={onNavigate} onStartStudy={onStartStudy} />
  </div>
}
