import { LockKeyhole, UserRoundPlus } from 'lucide-react'

export default function GuestChatQuotaGate({ limit = 10, onNavigate }) {
  return (
    <section
      aria-labelledby="guest-chat-quota-title"
      className="rounded-2xl border border-nexus-subtle bg-nexus-panel p-5 text-center shadow-glass sm:p-6"
    >
      <div className="mx-auto mb-3 grid h-10 w-10 place-items-center rounded-xl border border-nexus-purple/25 bg-nexus-purple/10 text-nexus-cyan">
        <LockKeyhole size={18} aria-hidden="true" />
      </div>
      <h2 id="guest-chat-quota-title" className="text-sm font-semibold text-slate-100">
        Your {limit} guest messages are used
      </h2>
      <p className="mx-auto mt-2 max-w-md text-xs leading-5 text-slate-400">
        Create an account or sign in to keep chatting. Your guest account and saved chat history stay associated with the same NEXUS identity when you convert it.
      </p>
      <button
        type="button"
        onClick={() => onNavigate?.('Account')}
        className="mx-auto mt-4 inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-gradient-to-r nexus-primary-button from-nexus-purple to-indigo-500 px-4 text-xs font-medium text-white shadow-[0_6px_22px_rgba(99,102,241,.22)] transition hover:brightness-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nexus-cyan"
      >
        <UserRoundPlus size={15} aria-hidden="true" />
        Sign in or create an account
      </button>
    </section>
  )
}
