import { useEffect, useState } from 'react'
import { Bell, Check, LoaderCircle, Mic, MonitorCog, Palette, RotateCcw, Settings2, Sparkles, UserRound, ShieldCheck } from 'lucide-react'
import GlassCard from '../components/ui/GlassCard.jsx'
import SettingsSection from '../components/settings/SettingsSection.jsx'
import SettingsToggle from '../components/settings/SettingsToggle.jsx'
import useSettingsPreferences from '../hooks/useSettingsPreferences.js'
import { settingsDefaults } from '../data/phase7Data.js'
import { useAuth } from '../context/AuthContext.js'
import { getAccountIdentityInfo } from '../lib/authForms.js'
import { fetchOwnerProfile, saveOwnerProfile, saveReminderPreferences, sendTestPushNotification } from '../lib/api.js'
import {
  PUSH_HONEST_LIMITS_COPY,
  browserTimezone,
  describeLastDelivery,
  describePushState,
  disablePushNotifications,
  enablePushNotifications,
  readPushState,
  syncReminderPreferences,
} from '../lib/pushNotifications.js'
import { REMINDER_LEAD_OPTIONS } from '../lib/taskReminders.js'

const appearanceOptions = [
  { id: 'midnight', label: 'Midnight', description: 'Neutral black, muted sage accent', swatches: ['#07080D', '#8AAC98', '#9EA3AE'] },
  { id: 'aurora', label: 'Aurora', description: 'Cool charcoal, muted sage accent', swatches: ['#070C0F', '#8AAC98', '#9EA3AE'] },
  { id: 'dusk', label: 'Dusk', description: 'Warm neutral black', swatches: ['#0C090F', '#9EA3AE', '#8AAC98'] },
]

export default function SettingsPage({ onNavigate }) {
  const [preferences, setPreferences] = useSettingsPreferences()
  const auth = useAuth()
  const metadata = auth.user?.user_metadata ?? {}
  const sessionName = typeof metadata.full_name === 'string' && metadata.full_name.trim()
    ? metadata.full_name.trim()
    : typeof metadata.name === 'string' && metadata.name.trim() ? metadata.name.trim() : ''
  const [profileSnapshot, setProfileSnapshot] = useState({ userId: null, value: '' })
  const [isSavingProfile, setIsSavingProfile] = useState(false)
  const [profileFeedback, setProfileFeedback] = useState(null)
  const profileName = profileSnapshot.userId === auth.userId ? profileSnapshot.value : sessionName
  const [ownerProfileState, setOwnerProfileState] = useState({ userId: null, status: 'idle', profile: null })
  const [ownerProfileDraft, setOwnerProfileDraft] = useState(null)
  const [isSavingOwnerProfile, setIsSavingOwnerProfile] = useState(false)
  const [ownerProfileFeedback, setOwnerProfileFeedback] = useState(null)

  useEffect(() => {
    setProfileSnapshot({ userId: auth.userId, value: sessionName })
    setProfileFeedback(null)
  }, [auth.userId, sessionName])

  useEffect(() => {
    const userId = auth.userId
    const canCheckOwner = !auth.isLoading && auth.isAuthenticated && auth.user && auth.isAnonymous === false
    setOwnerProfileState({ userId, status: canCheckOwner ? 'loading' : 'idle', profile: null })
    setOwnerProfileDraft(null)
    setOwnerProfileFeedback(null)
    setIsSavingOwnerProfile(false)
    if (!canCheckOwner) return undefined

    const controller = new AbortController()
    fetchOwnerProfile({ signal: controller.signal }).then((profile) => {
      if (controller.signal.aborted) return
      setOwnerProfileState({ userId, status: profile ? 'ready' : 'not_owner', profile })
      setOwnerProfileDraft(profile)
    }).catch(() => {
      if (!controller.signal.aborted) setOwnerProfileState({ userId, status: 'error', profile: null })
    })
    return () => controller.abort()
  }, [auth.isAuthenticated, auth.isAnonymous, auth.isLoading, auth.user, auth.userId])

  const updateGeneral = (field, value) => setPreferences((current) => ({
    ...current,
    general: { ...current.general, [field]: value },
  }))

  const updateReminders = (field, value) => {
    const next = { ...preferences.reminders, [field]: value }
    setPreferences((current) => ({
      ...current,
      reminders: { ...current.reminders, [field]: value },
    }))
    // Phase 4B: the server scheduler needs the same enabled/lead values.
    // Local settings stay the UI cache; a failed sync is surfaced, and
    // the next Settings visit re-syncs (server wins after first sync).
    if (!auth.isLoading && auth.isAuthenticated) {
      saveReminderPreferences({ ...next, timezone: browserTimezone() })
        .then(() => setReminderSyncFeedback(null))
        .catch(() => setReminderSyncFeedback('Reminder settings saved on this device, but syncing to the server failed. Push reminders may use the previous setting until sync succeeds.'))
    }
  }

  const updateVoice = (field, value) => setPreferences((current) => ({
    ...current,
    voice: { ...current.voice, [field]: value },
  }))

  const updatePersonalization = (field, value) => setPreferences((current) => ({
    ...current,
    personalization: { ...current.personalization, [field]: value },
  }))

  const [notificationPermission, setNotificationPermission] = useState(
    () => (typeof Notification === 'undefined' ? 'unsupported' : Notification.permission),
  )
  const requestNotificationPermission = async () => {
    if (typeof Notification === 'undefined') return
    try { setNotificationPermission(await Notification.requestPermission()) } catch { /* keep current state */ }
  }

  // Phase 4B push state. Reading state never registers the service
  // worker or prompts; only the Enable button below does that.
  const [pushState, setPushState] = useState(null)
  const [pushBusy, setPushBusy] = useState(false)
  const [pushFeedback, setPushFeedback] = useState(null)
  const [reminderSyncFeedback, setReminderSyncFeedback] = useState(null)

  const refreshPushState = async () => {
    try {
      setPushState(await readPushState())
    } catch {
      setPushState(null)
      setPushFeedback({ success: false, message: 'Push notification status could not be loaded right now.' })
    }
  }

  useEffect(() => {
    if (auth.isLoading || !auth.isAuthenticated) return undefined
    let cancelled = false
    // Server preference wins after first sync; reflect it in the UI.
    syncReminderPreferences({ local: preferences.reminders }).then((result) => {
      if (cancelled || !result.changed) return
      setPreferences((current) => ({
        ...current,
        reminders: { enabled: result.enabled, leadMinutes: result.leadMinutes },
      }))
    }).catch(() => { /* local settings remain in effect */ })
    readPushState().then((state) => { if (!cancelled) setPushState(state) }).catch(() => {
      if (!cancelled) setPushFeedback({ success: false, message: 'Push notification status could not be loaded right now.' })
    })
    return () => { cancelled = true }
    // Run once per signed-in account; preferences are read at mount time.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auth.isLoading, auth.isAuthenticated, auth.userId])

  const handleEnablePush = async () => {
    if (pushBusy) return
    setPushBusy(true)
    setPushFeedback(null)
    try {
      const result = await enablePushNotifications()
      setNotificationPermission(result.permission)
      if (result.subscribed) {
        setPushFeedback({ success: true, message: 'Push notifications enabled on this device. Send a test to confirm delivery.' })
      } else {
        setPushFeedback({ success: false, message: 'Notification permission was not granted, so push stays off. The in-app bell still works.' })
      }
      await refreshPushState()
    } catch (error) {
      setPushFeedback({ success: false, message: error.message || 'Push notifications could not be enabled.' })
    } finally {
      setPushBusy(false)
    }
  }

  const handleDisablePush = async () => {
    if (pushBusy) return
    setPushBusy(true)
    setPushFeedback(null)
    try {
      await disablePushNotifications()
      setPushFeedback({ success: true, message: 'Push notifications disabled on this device.' })
      await refreshPushState()
    } catch (error) {
      setPushFeedback({ success: false, message: error.message || 'Push notifications could not be disabled.' })
    } finally {
      setPushBusy(false)
    }
  }

  const handleTestPush = async () => {
    if (pushBusy) return
    setPushBusy(true)
    setPushFeedback(null)
    try {
      const result = await sendTestPushNotification()
      setPushFeedback(result.sent > 0
        ? { success: true, message: `Test notification sent to ${result.sent} device${result.sent === 1 ? '' : 's'}.` }
        : { success: false, message: 'The test notification could not be delivered. Check browser notification permission and try again.' })
      await refreshPushState()
    } catch (error) {
      setPushFeedback({ success: false, message: error.message || 'The test notification could not be sent.' })
    } finally {
      setPushBusy(false)
    }
  }

  const pushDescription = describePushState(
    !auth.isLoading && !auth.isAuthenticated
      ? { support: { supported: true }, permission: notificationPermission, status: { configured: true }, subscribed: false }
      : pushState,
  )

  const resetSettings = () => setPreferences(structuredClone(settingsDefaults))

  const saveProfileName = async (event) => {
    event.preventDefault()
    if (isSavingProfile || typeof auth.updateProfileName !== 'function') return
    setIsSavingProfile(true)
    setProfileFeedback(null)
    const result = await auth.updateProfileName(profileName)
    setIsSavingProfile(false)
    if (result?.success) {
      setProfileSnapshot({ userId: auth.userId, value: result.displayName })
      setProfileFeedback({ success: true, message: 'Your profile name was saved to your Supabase account.' })
    } else {
      setProfileFeedback({ success: false, message: result?.error || 'Your profile name could not be updated.' })
    }
  }

  const saveOwnerInformation = async (event) => {
    event.preventDefault()
    const userId = auth.userId
    if (isSavingOwnerProfile || !ownerProfileDraft || ownerProfileState.userId !== userId) return
    setIsSavingOwnerProfile(true)
    setOwnerProfileFeedback(null)
    try {
      const saved = await saveOwnerProfile(ownerProfileDraft)
      if (auth.userId !== userId || auth.isAnonymous !== false) return
      setOwnerProfileState({ userId, status: 'ready', profile: saved })
      setOwnerProfileDraft(saved)
      setOwnerProfileFeedback({ success: true, message: 'Owner information was saved securely to NEXUS storage.' })
    } catch (error) {
      if (auth.userId === userId) setOwnerProfileFeedback({ success: false, message: error.message || 'Owner information could not be saved.' })
    } finally {
      if (auth.userId === userId) setIsSavingOwnerProfile(false)
    }
  }

  const accountIdentity = getAccountIdentityInfo(auth.user, auth.isAnonymous)

  return (
    <div className="mx-auto w-full max-w-5xl pb-10">
      <div className="mb-7 flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
        <div><p className="text-[10px] font-medium uppercase tracking-[0.2em] text-nexus-cyan/70">Workspace preferences</p><h2 className="mt-2 text-2xl font-semibold tracking-tight text-white">Settings</h2><p className="mt-2 text-xs text-nexus-muted">Make your NEXUS workspace feel like yours.</p></div>
        <button type="button" onClick={resetSettings} className="flex min-h-11 items-center gap-2 self-start rounded-lg border border-nexus-subtle bg-white/[0.025] px-3 text-[10px] text-slate-500 transition hover:border-nexus-border hover:text-slate-200 sm:self-auto"><RotateCcw size={12} />Reset preferences</button>
      </div>

      <div className="space-y-6">
        <SettingsSection icon={UserRound} title="Account information" description="Details from your current Supabase session" delay={0}>
          <div className="flex flex-col gap-4 py-4 sm:flex-row sm:items-center sm:justify-between">
            {auth.isLoading ? <p role="status" className="text-xs text-slate-400">Loading your account…</p>
              : !auth.isAuthenticated || !auth.user ? <p className="text-xs text-slate-500">Sign in or continue as a guest to view account details.</p>
                : <dl className="grid min-w-0 flex-1 grid-cols-1 gap-3 sm:grid-cols-2">
                  <div><dt className="text-[9px] text-slate-600">Email</dt><dd className="mt-1 break-all text-xs text-slate-200">{auth.user.email || 'No email attached to this account'}</dd></div>
                  <div><dt className="text-[9px] text-slate-600">Account type</dt><dd className="mt-1 text-xs text-slate-200">{accountIdentity.label}</dd></div>
                  <div className="sm:col-span-2"><dt className="text-[9px] text-slate-600">Profile name</dt><dd className="mt-1 text-xs text-slate-200">{sessionName || 'No profile name set'}</dd></div>
                </dl>}
            {auth.isAuthenticated && <button type="button" onClick={() => onNavigate?.('Account')} className="min-h-11 shrink-0 rounded-lg border border-nexus-subtle px-3 text-[10px] text-slate-300 transition hover:border-nexus-cyan/25 hover:text-white">Manage account</button>}
          </div>
          {!auth.isLoading && auth.isAuthenticated && <form onSubmit={saveProfileName} className="grid gap-2 border-t border-nexus-subtle py-4 sm:grid-cols-[1fr_auto] sm:items-end">
            <label className="block text-[9px] text-slate-500" htmlFor="settings-profile-name">Edit profile name
              <input id="settings-profile-name" value={profileName} maxLength={80} onChange={(event) => { setProfileSnapshot({ userId: auth.userId, value: event.target.value }); setProfileFeedback(null) }} disabled={isSavingProfile} placeholder="Your name" className="mt-1 h-11 w-full rounded-lg border border-nexus-subtle bg-black/15 px-3 text-xs text-slate-200 outline-none focus:border-nexus-cyan/30 disabled:opacity-60" />
            </label>
            <button type="submit" disabled={isSavingProfile || !profileName.trim()} className="inline-flex min-h-11 items-center justify-center gap-2 rounded-lg border border-nexus-cyan/20 bg-nexus-cyan/[0.05] px-4 text-[10px] text-nexus-cyan disabled:cursor-not-allowed disabled:opacity-50">{isSavingProfile && <LoaderCircle size={13} className="animate-spin" />}{isSavingProfile ? 'Saving…' : 'Save profile name'}</button>
            {profileFeedback && <p role={profileFeedback.success ? 'status' : 'alert'} className={`text-[10px] sm:col-span-2 ${profileFeedback.success ? 'text-emerald-300' : 'text-rose-300'}`}>{profileFeedback.message}</p>}
          </form>}
        </SettingsSection>

        {!auth.isLoading && auth.isAuthenticated && auth.isAnonymous === false
          && ownerProfileState.userId === auth.userId && ownerProfileState.status !== 'not_owner'
          && <SettingsSection icon={ShieldCheck} title="NEXUS owner profile" description="Creator context is available only to the server-configured permanent owner account" delay={0.03}>
            {ownerProfileState.status === 'loading' && <p role="status" className="py-4 text-xs text-slate-500">Checking owner profile access…</p>}
            {ownerProfileState.status === 'error' && <p role="alert" className="py-4 text-xs text-rose-300">Owner profile is temporarily unavailable. Check the backend owner UUID configuration and try again.</p>}
            {ownerProfileState.status === 'ready' && ownerProfileDraft && <form onSubmit={saveOwnerInformation} className="grid gap-4 py-4 sm:grid-cols-2">
              <p className="text-[10px] leading-5 text-slate-500 sm:col-span-2">These details are stored in the backend database and supplied to AI Chat only for this verified owner account. They are not shared with other accounts.</p>
              {[
                ['name', 'Name', 120], ['role', 'Role', 120],
                ['project', 'Project', 160], ['education', 'Education', 200],
              ].map(([field, label, maxLength]) => <label key={field} className="block text-[9px] text-slate-500" htmlFor={`owner-profile-${field}`}>
                {label}
                <input id={`owner-profile-${field}`} value={ownerProfileDraft[field]} maxLength={maxLength} disabled={isSavingOwnerProfile}
                  onChange={(event) => { setOwnerProfileDraft((current) => ({ ...current, [field]: event.target.value })); setOwnerProfileFeedback(null) }}
                  className="mt-1 h-11 w-full rounded-lg border border-nexus-subtle bg-black/15 px-3 text-xs text-slate-200 outline-none focus:border-nexus-cyan/30 disabled:opacity-60" />
              </label>)}
              <div className="flex flex-wrap items-center gap-3 sm:col-span-2">
                <button type="submit" disabled={isSavingOwnerProfile || !['name', 'role', 'project', 'education'].every((field) => ownerProfileDraft[field]?.trim())}
                  className="inline-flex min-h-11 items-center justify-center gap-2 rounded-lg border border-nexus-cyan/20 bg-nexus-cyan/[0.05] px-4 text-[10px] text-nexus-cyan disabled:cursor-not-allowed disabled:opacity-50">
                  {isSavingOwnerProfile && <LoaderCircle size={13} className="animate-spin" />}{isSavingOwnerProfile ? 'Saving…' : 'Save owner information'}
                </button>
                {ownerProfileFeedback && <p role={ownerProfileFeedback.success ? 'status' : 'alert'} className={`text-[10px] ${ownerProfileFeedback.success ? 'text-emerald-300' : 'text-rose-300'}`}>{ownerProfileFeedback.message}</p>}
              </div>
            </form>}
          </SettingsSection>}

        <SettingsSection icon={Palette} title="Appearance" description="Choose the atmosphere for your workspace" delay={0.06}>
          <div className="grid grid-cols-1 gap-3 py-4 sm:grid-cols-3">{appearanceOptions.map((option) => {
            const selected = preferences.appearance === option.id
            return <button key={option.id} type="button" aria-pressed={selected} onClick={() => setPreferences((current) => ({ ...current, appearance: option.id }))} className={`rounded-xl border p-3 text-left transition ${selected ? 'border-nexus-cyan/25 bg-nexus-cyan/[0.045]' : 'border-nexus-subtle bg-black/[0.08] hover:border-nexus-border'}`}>
              <div className="mb-3 flex h-14 gap-1 overflow-hidden rounded-lg border border-nexus-subtle p-1" style={{ background: option.swatches[0] }}><span className="w-1/4 rounded bg-white/[0.06]" /><span className="flex-1 rounded p-2"><span className="block h-2 w-2/3 rounded" style={{ background: option.swatches[1] }} /><span className="mt-2 block h-4 rounded border border-nexus-subtle bg-white/[0.04]" /></span><span className="w-1/5 rounded" style={{ background: `${option.swatches[2]}25` }} /></div>
              <span className="flex items-center justify-between"><span><span className="block text-[10px] font-medium text-slate-200">{option.label}</span><span className="mt-1 block text-[9px] text-slate-600">{option.description}</span></span>{selected && <Check size={13} className="text-nexus-cyan" />}</span>
            </button>
          })}</div>
        </SettingsSection>

        <SettingsSection icon={Bell} title="Task reminders" description="In-app bell, browser alerts, and optional push after closing the tab" delay={0.12}>
          <SettingsToggle title="Task reminders" description="Show due and overdue tasks in the reminder bell and Dashboard." checked={preferences.reminders.enabled} onChange={(value) => updateReminders('enabled', value)} />
          <div className="flex flex-wrap items-center justify-between gap-3 py-4">
            <span><span className="block text-[11px] font-medium text-slate-300">Remind me</span><span className="mt-1 block text-[9px] text-slate-600">How early a task enters your reminder window.</span></span>
            <select aria-label="Reminder lead time" value={preferences.reminders.leadMinutes} disabled={!preferences.reminders.enabled} onChange={(event) => updateReminders('leadMinutes', Number(event.target.value))} className="h-11 rounded-lg border border-nexus-subtle bg-black/15 px-3 text-[10px] text-slate-200 outline-none focus:border-nexus-cyan/30 disabled:opacity-50">
              {REMINDER_LEAD_OPTIONS.map((option) => <option key={option.minutes} value={option.minutes}>{option.label}</option>)}
            </select>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-nexus-subtle py-4">
            <span><span className="block text-[11px] font-medium text-slate-300">Browser notifications</span><span className="mt-1 block max-w-md text-[9px] leading-4 text-slate-600">Optional alerts while the NEXUS tab is open. Push below covers the closed-tab case when the server is configured.</span></span>
            {notificationPermission === 'granted'
              ? <span className="text-[10px] text-emerald-300">Enabled in this browser</span>
              : notificationPermission === 'denied'
                ? <span className="text-[10px] text-slate-500">Blocked in browser settings</span>
                : notificationPermission === 'unsupported'
                  ? <span className="text-[10px] text-slate-500">Not supported in this browser</span>
                  : <button type="button" onClick={requestNotificationPermission} className="min-h-11 rounded-lg border border-nexus-cyan/20 bg-nexus-cyan/[0.05] px-4 text-[10px] text-nexus-cyan">Enable browser notifications</button>}
          </div>
          <div className="border-t border-nexus-subtle py-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span><span className="block text-[11px] font-medium text-slate-300">Push notifications (closed tab)</span><span className="mt-1 block max-w-md text-[9px] leading-4 text-slate-600">{!auth.isLoading && !auth.isAuthenticated ? 'Sign in to enable push reminders on this device.' : pushDescription.label}</span></span>
              {!auth.isLoading && auth.isAuthenticated && (
                <span className="flex flex-wrap items-center gap-2">
                  {pushDescription.kind === 'enabled'
                    ? <>
                      <button type="button" onClick={handleTestPush} disabled={pushBusy} className="inline-flex min-h-11 items-center gap-2 rounded-lg border border-nexus-cyan/20 bg-nexus-cyan/[0.05] px-4 text-[10px] text-nexus-cyan disabled:cursor-not-allowed disabled:opacity-50">{pushBusy && <LoaderCircle size={13} className="animate-spin" />}Send test notification</button>
                      <button type="button" onClick={handleDisablePush} disabled={pushBusy} className="min-h-11 rounded-lg border border-nexus-subtle px-4 text-[10px] text-slate-300 disabled:cursor-not-allowed disabled:opacity-50">Disable push</button>
                    </>
                    : (pushDescription.kind === 'disabled' || pushDescription.kind === 'loading')
                      ? <button type="button" onClick={handleEnablePush} disabled={pushBusy || pushDescription.kind === 'loading'} className="inline-flex min-h-11 items-center gap-2 rounded-lg border border-nexus-cyan/20 bg-nexus-cyan/[0.05] px-4 text-[10px] text-nexus-cyan disabled:cursor-not-allowed disabled:opacity-50">{pushBusy && <LoaderCircle size={13} className="animate-spin" />}Enable push notifications</button>
                      : null}
                </span>
              )}
            </div>
            <p className="mt-3 max-w-xl text-[9px] leading-4 text-slate-600">{PUSH_HONEST_LIMITS_COPY}</p>
            {pushState?.status && <p className="mt-2 text-[9px] leading-4 text-slate-500">{describeLastDelivery(pushState.status)}</p>}
            {pushFeedback && <p role={pushFeedback.success ? 'status' : 'alert'} className={`mt-2 text-[10px] ${pushFeedback.success ? 'text-emerald-300' : 'text-rose-300'}`}>{pushFeedback.message}</p>}
            {reminderSyncFeedback && <p role="alert" className="mt-2 text-[10px] text-rose-300">{reminderSyncFeedback}</p>}
          </div>
        </SettingsSection>

        <SettingsSection icon={Mic} title="Voice assistant" description="Speak to NEXUS and listen to responses (browser speech, Chrome/Edge)" delay={0.15}>
          <SettingsToggle title="Voice input" description="Show the microphone button in AI Assistant. Push to talk only; the transcript is editable before sending." checked={preferences.voice.inputEnabled} onChange={(value) => updateVoice('inputEnabled', value)} />
          <SettingsToggle title="Voice output" description="Show a Listen button on AI responses. Responses are never spoken automatically." checked={preferences.voice.outputEnabled} onChange={(value) => updateVoice('outputEnabled', value)} />
        </SettingsSection>


        <SettingsSection icon={Sparkles} title="Personalization" description="How NEXUS answers and plans around your day" delay={0.16}>
          <div className="flex flex-wrap items-center justify-between gap-3 py-4">
            <span><span className="block text-[11px] font-medium text-slate-300">Response style</span><span className="mt-1 block text-[9px] text-slate-600">How detailed AI answers should be.</span></span>
            <select aria-label="Response style" value={preferences.personalization.responseStyle} onChange={(event) => updatePersonalization('responseStyle', event.target.value)} className="h-11 rounded-lg border border-nexus-subtle bg-black/15 px-3 text-[10px] text-slate-200 outline-none focus:border-nexus-cyan/30">
              <option value="concise">Concise</option>
              <option value="balanced">Balanced</option>
              <option value="detailed">Detailed</option>
            </select>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-nexus-subtle py-4">
            <span><span className="block text-[11px] font-medium text-slate-300">Chat language</span><span className="mt-1 block text-[9px] text-slate-600">Language NEXUS replies in.</span></span>
            <select aria-label="Chat language" value={preferences.personalization.language} onChange={(event) => updatePersonalization('language', event.target.value)} className="h-11 rounded-lg border border-nexus-subtle bg-black/15 px-3 text-[10px] text-slate-200 outline-none focus:border-nexus-cyan/30">
              <option value="english">English</option>
              <option value="hinglish">Hinglish (Roman Hindi + English)</option>
            </select>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-nexus-subtle py-4">
            <span><span className="block text-[11px] font-medium text-slate-300">Preferred focus hours</span><span className="mt-1 block max-w-md text-[9px] leading-4 text-slate-600">Your usual study/work window. NEXUS prefers scheduling suggestions inside it.</span></span>
            <span className="flex items-center gap-2">
              <select aria-label="Focus start hour" value={preferences.personalization.focusStartHour} onChange={(event) => updatePersonalization('focusStartHour', Number(event.target.value))} className="h-11 rounded-lg border border-nexus-subtle bg-black/15 px-3 text-[10px] text-slate-200 outline-none focus:border-nexus-cyan/30">
                {Array.from({ length: 24 }, (_, hour) => <option key={hour} value={hour}>{String(hour).padStart(2, '0')}:00</option>)}
              </select>
              <span className="text-[10px] text-slate-500">to</span>
              <select aria-label="Focus end hour" value={preferences.personalization.focusEndHour} onChange={(event) => updatePersonalization('focusEndHour', Number(event.target.value))} className="h-11 rounded-lg border border-nexus-subtle bg-black/15 px-3 text-[10px] text-slate-200 outline-none focus:border-nexus-cyan/30">
                {Array.from({ length: 24 }, (_, index) => index + 1).map((hour) => <option key={hour} value={hour}>{String(hour).padStart(2, '0')}:00</option>)}
              </select>
            </span>
          </div>
        </SettingsSection>

        <SettingsSection icon={Settings2} title="General" description="Fine tune how the workspace behaves" delay={0.18}>
          <SettingsToggle title="Compact interface" description="Use a tighter layout for lists and panels." checked={preferences.general.compact} onChange={(value) => updateGeneral('compact', value)} />
          <SettingsToggle title="Enter to send messages" description="Press Enter to send, or Shift + Enter for a new line." checked={preferences.general.enterToSend} onChange={(value) => updateGeneral('enterToSend', value)} />
          <div className="flex flex-wrap items-center justify-between gap-3 py-4"><span><span className="block text-[11px] font-medium text-slate-300">Interface language</span><span className="mt-1 block text-[9px] text-slate-600">Language selection is unavailable; the interface currently uses English (US).</span></span><span aria-disabled="true" className="flex h-11 items-center rounded-lg border border-nexus-subtle bg-black/10 px-3 text-[10px] text-slate-500">English (US)</span></div>
        </SettingsSection>

        <div className="flex items-center gap-2 px-1 text-[9px] text-slate-600"><MonitorCog size={12} />Preferences are stored locally in a namespace for your signed-in UUID. Guest accounts retain their preferences when converted because the UUID is preserved.</div>
      </div>
    </div>
  )
}
