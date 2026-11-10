import { Bell, Check, MonitorCog, Palette, RotateCcw, Settings2, UserRound } from 'lucide-react'
import GlassCard from '../components/ui/GlassCard.jsx'
import SettingsSection from '../components/settings/SettingsSection.jsx'
import SettingsToggle from '../components/settings/SettingsToggle.jsx'
import useSettingsPreferences from '../hooks/useSettingsPreferences.js'
import { settingsDefaults } from '../data/phase7Data.js'
import { useAuth } from '../context/AuthContext.js'
import { getAccountIdentityInfo } from '../lib/authForms.js'

const appearanceOptions = [
  { id: 'midnight', label: 'Midnight', description: 'Deep navy and violet', swatches: ['#05060F', '#8B5CF6', '#22D3EE'] },
  { id: 'aurora', label: 'Aurora', description: 'Cool blue and cyan', swatches: ['#07121C', '#22D3EE', '#818CF8'] },
  { id: 'dusk', label: 'Dusk', description: 'Soft indigo and rose', swatches: ['#100B1D', '#A78BFA', '#F472B6'] },
]

export default function SettingsPage({ onNavigate }) {
  const [preferences, setPreferences] = useSettingsPreferences()
  const auth = useAuth()
  const updateNotification = (field, value) => setPreferences((current) => ({ ...current, notifications: { ...current.notifications, [field]: value } }))
  const updateGeneral = (field, value) => setPreferences((current) => ({ ...current, general: { ...current.general, [field]: value } }))

  const resetSettings = () => {
    setPreferences(structuredClone(settingsDefaults))
  }

  const accountIdentity = getAccountIdentityInfo(auth.user, auth.isAnonymous)

  return (
    <div className="mx-auto w-full max-w-5xl pb-10">
      <div className="mb-7 flex flex-col justify-between gap-4 sm:flex-row sm:items-end"><div><p className="text-[10px] font-medium uppercase tracking-[0.2em] text-nexus-cyan/70">Workspace preferences</p><h2 className="mt-2 text-2xl font-semibold tracking-tight text-white">Settings</h2><p className="mt-2 text-xs text-nexus-muted">Make your NEXUS workspace feel like yours.</p></div><button type="button" onClick={resetSettings} className="flex items-center gap-2 self-start rounded-lg border border-white/[0.07] bg-white/[0.025] px-3 py-2 text-[10px] text-slate-500 transition hover:border-white/15 hover:text-slate-200 sm:self-auto"><RotateCcw size={12} />Reset preferences</button></div>

      <div className="space-y-6">
        <SettingsSection icon={UserRound} title="Account information" description="Details from your current Supabase session" delay={0}>
          <div className="flex flex-col gap-4 py-4 sm:flex-row sm:items-center sm:justify-between">
            {auth.isLoading ? <p role="status" className="text-xs text-slate-400">Loading your account…</p>
              : !auth.isAuthenticated || !auth.user ? <p className="text-xs text-slate-500">Sign in or continue as a guest to view account details.</p>
                : <dl className="grid min-w-0 flex-1 grid-cols-1 gap-3 sm:grid-cols-2">
                  <div><dt className="text-[9px] text-slate-600">Email</dt><dd className="mt-1 break-all text-xs text-slate-200">{auth.user.email || 'No email attached to this account'}</dd></div>
                  <div><dt className="text-[9px] text-slate-600">Account type</dt><dd className="mt-1 text-xs text-slate-200">{accountIdentity.label}</dd></div>
                </dl>}
            {auth.isAuthenticated && <button type="button" onClick={() => onNavigate?.('Account')} className="min-h-11 shrink-0 rounded-lg border border-white/[0.08] px-3 text-[10px] text-slate-300 transition hover:border-nexus-cyan/25 hover:text-white">Manage account</button>}
          </div>
        </SettingsSection>

        <SettingsSection icon={Palette} title="Appearance" description="Choose the atmosphere for your workspace" delay={0.06}>
          <div className="grid grid-cols-1 gap-3 py-4 sm:grid-cols-3">{appearanceOptions.map((option) => { const selected = preferences.appearance === option.id; return <button key={option.id} type="button" aria-pressed={selected} onClick={() => setPreferences((current) => ({ ...current, appearance: option.id }))} className={`rounded-xl border p-3 text-left transition ${selected ? 'border-nexus-cyan/25 bg-nexus-cyan/[0.045]' : 'border-white/[0.06] bg-black/[0.08] hover:border-white/[0.13]'}`}><div className="mb-3 flex h-14 gap-1 overflow-hidden rounded-lg border border-white/[0.05] p-1" style={{ background: option.swatches[0] }}><span className="w-1/4 rounded bg-white/[0.06]" /><span className="flex-1 rounded p-2"><span className="block h-2 w-2/3 rounded" style={{ background: option.swatches[1] }} /><span className="mt-2 block h-4 rounded border border-white/[0.07] bg-white/[0.04]" /></span><span className="w-1/5 rounded" style={{ background: `${option.swatches[2]}25` }} /></div><span className="flex items-center justify-between"><span><span className="block text-[10px] font-medium text-slate-200">{option.label}</span><span className="mt-1 block text-[9px] text-slate-600">{option.description}</span></span>{selected && <Check size={13} className="text-nexus-cyan" />}</span></button> })}</div>
        </SettingsSection>

        <SettingsSection icon={Bell} title="Notifications" description="Saved notification preferences; delivery is not configured" delay={0.12}>
          <SettingsToggle title="Product updates" description="Local preference only. NEXUS does not send these notifications." checked={preferences.notifications.product} onChange={(value) => updateNotification('product', value)} />
          <SettingsToggle title="Activity summaries" description="Local preference only. No scheduled summary service is connected." checked={preferences.notifications.activity} onChange={(value) => updateNotification('activity', value)} />
          <SettingsToggle title="Tips and recommendations" description="Local preference only. NEXUS does not send these notifications." checked={preferences.notifications.tips} onChange={(value) => updateNotification('tips', value)} />
        </SettingsSection>

        <SettingsSection icon={Settings2} title="General" description="Fine tune how the workspace behaves" delay={0.18}>
          <SettingsToggle title="Compact interface" description="Use a tighter layout for lists and panels." checked={preferences.general.compact} onChange={(value) => updateGeneral('compact', value)} />
          <SettingsToggle title="Enter to send messages" description="Press Enter to send, or Shift + Enter for a new line." checked={preferences.general.enterToSend} onChange={(value) => updateGeneral('enterToSend', value)} />
          <label className="flex flex-wrap items-center justify-between gap-3 py-4"><span><span className="block text-[11px] font-medium text-slate-300">Language</span><span className="mt-1 block text-[9px] text-slate-600">Language used for your interface.</span></span><select value={preferences.general.language} onChange={(event) => updateGeneral('language', event.target.value)} className="h-11 max-w-full rounded-lg border border-white/[0.08] bg-[#111321] px-3 text-[10px] text-slate-300 outline-none focus:border-nexus-purple/35"><option>English (US)</option><option>English (UK)</option><option>Hindi</option><option>日本語</option></select></label>
        </SettingsSection>

        <div className="flex items-center gap-2 px-1 text-[9px] text-slate-600"><MonitorCog size={12} />Preferences are stored locally in a namespace for your signed-in UUID. Notification settings do not trigger delivery.</div>
      </div>
    </div>
  )
}
