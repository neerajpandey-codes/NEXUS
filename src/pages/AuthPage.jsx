import { useEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { ArrowLeft, CheckCircle2, Eye, EyeOff, LoaderCircle, LockKeyhole, LogOut, MailCheck, Sparkles, UserRound, UserRoundPlus } from 'lucide-react'
import GlassCard from '../components/ui/GlassCard.jsx'
import { useAuth } from '../context/AuthContext.js'
import { createAuthFormActions, createGoogleOAuthAction, createPasswordResetAction, continueToWorkspace, getAccountIdentityInfo, googleOAuthCallbackError, requestGoogleOAuth, shouldConfirmGuestAccountSwitch, validateAuthForm } from '../lib/authForms.js'
import { supabase, supabaseConfigurationError } from '../lib/supabase.js'
import { useModalFocus } from '../hooks/useModalFocus.js'

const inputClass = 'nexus-control mt-2 min-h-12 w-full rounded-xl border border-nexus-border bg-nexus-input/75 px-4 text-sm text-slate-100 outline-none transition placeholder:text-slate-600 focus:border-nexus-cyan/40 focus:ring-2 focus:ring-nexus-cyan/10'
const buttonClass = 'inline-flex min-h-11 items-center justify-center gap-2 rounded-xl border px-4 text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-50'

export default function AuthPage({ onNavigate, initialMode = 'login' }) {
  const auth = useAuth()
  const actions = useMemo(() => createAuthFormActions(supabase), [])
  const startGoogleOAuth = useMemo(() => createGoogleOAuthAction(supabase), [])
  const requestPasswordReset = useMemo(() => createPasswordResetAction(supabase), [])
  const requestLock = useRef(false)
  const oauthLock = useRef(false)
  const linkLock = useRef(false)
  const emailLinkLock = useRef(false)
  const passwordSetupLock = useRef(false)
  const signOutLock = useRef(false)
  const resetLock = useRef(false)
  const recoveryLock = useRef(false)
  const [mode, setMode] = useState(initialMode === 'signup' ? 'signup' : 'login')
  const [email, setEmail] = useState('')
  const [guestLinkEmail, setGuestLinkEmail] = useState('')
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [showConfirmation, setShowConfirmation] = useState(false)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [isStartingGuest, setIsStartingGuest] = useState(false)
  const [isStartingGoogle, setIsStartingGoogle] = useState(false)
  const [isLinkingGoogle, setIsLinkingGoogle] = useState(false)
  const [isLinkingEmail, setIsLinkingEmail] = useState(false)
  const [isSettingGuestPassword, setIsSettingGuestPassword] = useState(false)
  const [guestPassword, setGuestPassword] = useState('')
  const [guestPasswordConfirmation, setGuestPasswordConfirmation] = useState('')
  const [isSigningOut, setIsSigningOut] = useState(false)
  const [isRequestingReset, setIsRequestingReset] = useState(false)
  const [recoveryPassword, setRecoveryPassword] = useState('')
  const [recoveryPasswordConfirmation, setRecoveryPasswordConfirmation] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [emailLinkNotice, setEmailLinkNotice] = useState('')
  const [pendingSwitch, setPendingSwitch] = useState(null)
  const stayGuestButtonRef = useRef(null)
  const cancelGuestSwitch = () => {
    if (isSubmitting || isStartingGoogle) return
    setPendingSwitch(null)
    setPassword('')
    setConfirmPassword('')
  }
  const guestSwitchDialogRef = useModalFocus({
    active: Boolean(pendingSwitch),
    onEscape: cancelGuestSwitch,
    initialFocusRef: stayGuestButtonRef,
  })

  useEffect(() => {
    if (typeof window === 'undefined') return
    const callbackError = googleOAuthCallbackError(window.location.search, window.location.hash)
    if (callbackError) {
      setError(callbackError)
      const url = new URL(window.location.href)
      for (const key of ['error', 'error_code', 'error_description']) url.searchParams.delete(key)
      const hashParams = new URLSearchParams(url.hash.replace(/^#/, ''))
      for (const key of ['error', 'error_code', 'error_description']) hashParams.delete(key)
      url.hash = hashParams.toString()
      window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`)
    }

    const handlePageShow = (event) => {
      if (!event.persisted) return
      if (oauthLock.current) {
        oauthLock.current = false
        setIsStartingGoogle(false)
        setNotice('Google sign-in was cancelled. Your current session is unchanged.')
      }
    }
    window.addEventListener('pageshow', handlePageShow)
    return () => window.removeEventListener('pageshow', handlePageShow)
  }, [])

  useEffect(() => {
    if (!auth.googleGuestLinkResult) return
    linkLock.current = false
    setIsLinkingGoogle(false)
  }, [auth.googleGuestLinkResult])

  useEffect(() => {
    if (auth.emailGuestLinkResult) {
      emailLinkLock.current = false
      setIsLinkingEmail(false)
    }
  }, [auth.emailGuestLinkResult])

  const clearFeedback = () => {
    setError('')
    setNotice('')
    setEmailLinkNotice('')
    setPendingSwitch(null)
  }

  const runAuthRequest = async (requestMode, values) => {
    if (requestLock.current) return
    requestLock.current = true
    setIsSubmitting(true)
    setError('')
    setNotice('')
    try {
      const result = await actions.submit(requestMode, values)
      if (result.error) {
        setError(result.error)
      } else if (result.requiresEmailConfirmation) {
        setNotice(auth.isAnonymous
          ? 'Your account was created. Check your email to confirm it. Your current guest session remains separate and its data was not merged.'
          : 'Your account was created. Check your email for a confirmation link before signing in.')
      } else if (requestMode === 'signup') {
        setNotice('Your account is ready. You are now signed in.')
      } else {
        setNotice('You are signed in. Your NEXUS session is updating.')
      }
      setPassword('')
      setConfirmPassword('')
    } catch {
      setError(requestMode === 'signup'
        ? 'We could not create your account right now. Please try again.'
        : 'We could not sign you in right now. Please try again.')
    } finally {
      requestLock.current = false
      setIsSubmitting(false)
      setPendingSwitch(null)
    }
  }

  const handleSubmit = async (event) => {
    event.preventDefault()
    if (requestLock.current || isSubmitting || linkLock.current || isLinkingGoogle) return
    clearFeedback()
    const values = { email, password, confirmPassword }
    const validation = validateAuthForm(mode, values)
    if (!validation.valid) {
      setError(validation.error)
      return
    }

    if (shouldConfirmGuestAccountSwitch(auth.isAnonymous)) {
      setPendingSwitch({ mode, values })
      return
    }
    await runAuthRequest(mode, values)
  }

  const runGoogleOAuth = async () => {
    if (oauthLock.current || isStartingGoogle || isSubmitting) return
    oauthLock.current = true
    setIsStartingGoogle(true)
    setError('')
    setNotice('')
    setPendingSwitch(null)
    try {
      const result = await startGoogleOAuth()
      if (result.error) {
        setError(result.error)
        oauthLock.current = false
        setIsStartingGoogle(false)
      } else {
        setNotice('Redirecting to Google securely...')
      }
    } catch {
      setError('Google sign-in could not be completed. Please try again.')
      oauthLock.current = false
      setIsStartingGoogle(false)
    }
  }

  const handleGoogleClick = () => {
    if (oauthLock.current || isStartingGoogle || isSubmitting || linkLock.current || isLinkingGoogle) return
    clearFeedback()
    const request = requestGoogleOAuth({ isAnonymous: auth.isAnonymous, start: runGoogleOAuth })
    if (request.requiresConfirmation) {
      setPendingSwitch({ mode: 'google' })
      return
    }
    void request
  }

  const handleLinkGoogleClick = async () => {
    if (linkLock.current || isLinkingGoogle || isSubmitting || isStartingGoogle) return
    linkLock.current = true
    setIsLinkingGoogle(true)
    setError('')
    setNotice('')
    try {
      if (typeof auth.linkGoogleGuest !== 'function') {
        setError('Google account linking is unavailable. Check the Supabase configuration and try again.')
        linkLock.current = false
        setIsLinkingGoogle(false)
        return
      }
      const result = await auth.linkGoogleGuest()
      if (result?.error) {
        setError(result.error)
        linkLock.current = false
        setIsLinkingGoogle(false)
      } else if (result?.redirecting) {
        setNotice('Redirecting to Google to link this guest account...')
      }
    } catch {
      setError('Google could not be linked to this guest session. Your guest session remains unchanged.')
      linkLock.current = false
      setIsLinkingGoogle(false)
    }
  }

  const handleEmailLink = async (event) => {
    event.preventDefault()
    if (emailLinkLock.current || isLinkingEmail || !auth.isAnonymous) return
    emailLinkLock.current = true
    setIsLinkingEmail(true)
    setError('')
    setNotice('')
    setEmailLinkNotice('')
    try {
      if (typeof auth.linkEmailGuest !== 'function') {
        setError('Email account linking is unavailable. Check the Supabase configuration and try again.')
        return
      }
      const result = await auth.linkEmailGuest(guestLinkEmail)
      if (result?.error) setError(result.error)
      else {
        setEmailLinkNotice(`Verification email sent to ${result.email || guestLinkEmail.trim()}. Open it in this browser to keep your guest session.`)
      }
    } catch {
      setError('Email could not be linked to this guest session. Your guest session remains unchanged.')
    } finally {
      emailLinkLock.current = false
      setIsLinkingEmail(false)
    }
  }

  const handleGuestPasswordSetup = async (event) => {
    event.preventDefault()
    if (passwordSetupLock.current || isSettingGuestPassword) return
    if (guestPassword.length < 8) {
      setError('Use a password with at least 8 characters.')
      return
    }
    if (guestPassword !== guestPasswordConfirmation) {
      setError('The passwords do not match.')
      return
    }
    passwordSetupLock.current = true
    setIsSettingGuestPassword(true)
    setError('')
    setNotice('')
    try {
      const result = await auth.setEmailGuestPassword(guestPassword)
      if (result?.error) setError(result.error)
      else setNotice('Your guest account is now secured with email and password. Your NEXUS user ID is unchanged.')
    } catch {
      setError('Password setup could not be completed. Your session remains active.')
    } finally {
      setGuestPassword('')
      setGuestPasswordConfirmation('')
      passwordSetupLock.current = false
      setIsSettingGuestPassword(false)
    }
  }

  const handleSignOut = async () => {
    if (signOutLock.current || typeof auth.signOut !== 'function') return
    signOutLock.current = true
    setIsSigningOut(true)
    setError('')
    setNotice('')
    try {
      const result = await auth.signOut()
      if (result?.error) setError(result.error)
      else setNotice('You are signed out. Your saved data has not been deleted.')
    } catch {
      setError('NEXUS could not sign you out. Your session is unchanged.')
    } finally {
      signOutLock.current = false
      setIsSigningOut(false)
    }
  }

  const handlePasswordReset = async () => {
    const identity = getAccountIdentityInfo(auth.user, auth.isAnonymous)
    if (resetLock.current || !identity.hasEmailPassword || !auth.user?.email) return
    resetLock.current = true
    setIsRequestingReset(true)
    setError('')
    setNotice('')
    try {
      const result = await requestPasswordReset(auth.user.email)
      if (result?.error) setError(result.error)
      else setNotice(result.message)
    } catch {
      setError('Password reset could not be requested. Please try again.')
    } finally {
      resetLock.current = false
      setIsRequestingReset(false)
    }
  }

  const handleRecoveryPassword = async (event) => {
    event.preventDefault()
    if (recoveryLock.current || isSettingGuestPassword) return
    if (recoveryPassword.length < 8) {
      setError('Use a password with at least 8 characters.')
      return
    }
    if (recoveryPassword !== recoveryPasswordConfirmation) {
      setError('The passwords do not match.')
      return
    }
    recoveryLock.current = true
    setIsSettingGuestPassword(true)
    setError('')
    try {
      const result = await auth.completePasswordRecovery?.(recoveryPassword)
      if (result?.error) setError(result.error)
    } catch {
      setError('The password could not be updated. Please try again.')
    } finally {
      setRecoveryPassword('')
      setRecoveryPasswordConfirmation('')
      recoveryLock.current = false
      setIsSettingGuestPassword(false)
    }
  }

  const confirmGuestSwitch = () => {
    if (pendingSwitch?.mode === 'google') {
      void requestGoogleOAuth({ isAnonymous: auth.isAnonymous, confirmed: true, start: runGoogleOAuth })
      return
    }
    if (pendingSwitch) void runAuthRequest(pendingSwitch.mode, pendingSwitch.values)
  }

  const continueAsGuest = async () => {
    if (isStartingGuest || isSubmitting || linkLock.current || isLinkingGoogle) return
    setError('')
    setNotice('')
    setIsStartingGuest(true)
    try {
      const result = await continueToWorkspace({
        isAuthenticated: auth.isAuthenticated,
        signInAsGuest: auth.signInAsGuest,
        onNavigate,
      })
      if (result?.error) setError(result.error)
    } catch {
      setError('Guest access is temporarily unavailable. Please try again.')
    } finally {
      setIsStartingGuest(false)
    }
  }

  const accountIdentity = getAccountIdentityInfo(auth.user, auth.isAnonymous)
  const resetSupported = auth.isAuthenticated && auth.isAnonymous === false
    && accountIdentity.hasEmailPassword && Boolean(auth.user?.email)

  if (auth.isLoading) {
    return <div className="mx-auto grid min-h-[55vh] max-w-xl place-items-center px-2">
      <GlassCard className="w-full p-8 text-center sm:p-10">
        <LoaderCircle className="mx-auto animate-spin text-nexus-cyan" size={24} aria-hidden="true" />
        <p role="status" className="mt-4 text-sm text-slate-300">Restoring your NEXUS session...</p>
      </GlassCard>
    </div>
  }

  if (auth.isPasswordRecovery) {
    if (!auth.isAuthenticated || auth.isAnonymous !== false) {
      return <motion.section className="mx-auto max-w-xl py-6 sm:py-12"><GlassCard className="p-6 sm:p-9"><h1 className="text-xl font-semibold text-white">Password recovery unavailable</h1><p role="alert" className="mt-3 text-sm text-rose-200">This recovery link has no verified permanent account session. Request a new password reset link and try again.</p></GlassCard></motion.section>
    }
    return <motion.section initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} className="mx-auto max-w-xl py-6 sm:py-12">
      <GlassCard className="p-6 sm:p-9"><div className="grid h-11 w-11 place-items-center rounded-xl border border-nexus-cyan/20 bg-nexus-cyan/[0.08] text-nexus-cyan"><LockKeyhole size={19} /></div><p className="mt-5 text-[10px] font-medium uppercase tracking-[0.18em] text-nexus-cyan">Account recovery</p><h1 className="mt-2 text-2xl font-semibold text-white">Choose a new password</h1><p className="mt-2 break-all text-xs text-slate-400">{auth.user?.email || 'Verified account'} · password stays only in this form.</p>
        {error && <p role="alert" className="mt-4 rounded-lg border border-rose-300/15 bg-rose-300/[0.06] px-3 py-2.5 text-xs text-rose-200">{error}</p>}
        <form className="mt-5 space-y-4" onSubmit={handleRecoveryPassword}>
          <label className="block text-[11px] text-slate-300" htmlFor="recovery-new-password">New password<input id="recovery-new-password" type="password" autoComplete="new-password" minLength={8} value={recoveryPassword} onChange={(event) => setRecoveryPassword(event.target.value)} className={inputClass} disabled={isSettingGuestPassword} /></label>
          <label className="block text-[11px] text-slate-300" htmlFor="recovery-confirm-password">Confirm new password<input id="recovery-confirm-password" type="password" autoComplete="new-password" minLength={8} value={recoveryPasswordConfirmation} onChange={(event) => setRecoveryPasswordConfirmation(event.target.value)} className={inputClass} disabled={isSettingGuestPassword} /></label>
          <button type="submit" disabled={isSettingGuestPassword} className={`${buttonClass} w-full border-nexus-cyan/25 bg-nexus-cyan/[0.08] text-nexus-cyan`}>{isSettingGuestPassword ? <LoaderCircle size={14} className="animate-spin" /> : <LockKeyhole size={14} />}{isSettingGuestPassword ? 'Updating password…' : 'Update password'}</button>
        </form>
      </GlassCard>
    </motion.section>
  }

  if (auth.emailGuestLinkResult?.verified && auth.isAuthenticated && auth.isAnonymous === false) {
    return <motion.section initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} className="mx-auto max-w-2xl py-6 sm:py-12">
      <GlassCard className="relative overflow-hidden p-6 sm:p-10">
        <div className="pointer-events-none absolute -right-16 -top-20 h-56 w-56 rounded-full bg-nexus-cyan/[0.08] blur-3xl" />
        <div className="relative">
          <span className="grid h-12 w-12 place-items-center rounded-2xl border border-emerald-300/20 bg-emerald-300/[0.08] text-emerald-200"><CheckCircle2 size={22} /></span>
          <p className="mt-6 text-[10px] font-medium uppercase tracking-[0.22em] text-nexus-cyan">Email verified</p>
          <h2 className="mt-2 text-2xl font-semibold tracking-tight text-white">Set a password</h2>
          <p className="mt-3 text-sm text-slate-400">{auth.emailGuestLinkResult.email} is verified for this guest account. Your guest identity is preserved.</p>
          {error && <p role="alert" className="mt-4 rounded-lg border border-rose-300/15 bg-rose-300/[0.06] px-3 py-2.5 text-xs leading-5 text-rose-200">{error}</p>}
          {notice && <p role="status" className="mt-4 rounded-lg border border-emerald-300/15 bg-emerald-300/[0.06] px-3 py-2.5 text-xs leading-5 text-emerald-200">{notice}</p>}
          <form className="mt-6 space-y-4" onSubmit={handleGuestPasswordSetup}>
            <label className="block text-[11px] font-medium text-slate-300" htmlFor="guest-new-password">Password
              <input id="guest-new-password" type="password" autoComplete="new-password" minLength={8} value={guestPassword} onChange={(event) => setGuestPassword(event.target.value)} placeholder="At least 8 characters" className={inputClass} disabled={isSettingGuestPassword || auth.emailGuestLinkResult.completed} />
            </label>
            <label className="block text-[11px] font-medium text-slate-300" htmlFor="guest-confirm-password">Confirm password
              <input id="guest-confirm-password" type="password" autoComplete="new-password" minLength={8} value={guestPasswordConfirmation} onChange={(event) => setGuestPasswordConfirmation(event.target.value)} placeholder="Re-enter your password" className={inputClass} disabled={isSettingGuestPassword || auth.emailGuestLinkResult.completed} />
            </label>
            {!auth.emailGuestLinkResult.completed && <button type="submit" disabled={isSettingGuestPassword} className={`${buttonClass} w-full border-nexus-purple/30 bg-gradient-to-r from-nexus-purple/20 to-nexus-cyan/[0.08] text-white hover:border-nexus-cyan/30`}>
              {isSettingGuestPassword ? <LoaderCircle size={15} className="animate-spin" /> : <LockKeyhole size={15} />}
              {isSettingGuestPassword ? 'Securing account...' : 'Set password'}
            </button>}
          </form>
          <button type="button" onClick={() => onNavigate('Dashboard')} className={`${buttonClass} mt-4 w-full border-nexus-border bg-white/[0.025] text-slate-300 hover:bg-white/[0.06]`}><ArrowLeft size={14} /> Return to workspace</button>
        </div>
      </GlassCard>
    </motion.section>
  }

  if (auth.isAuthenticated && !auth.isAnonymous) {
    return <motion.section initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} className="mx-auto max-w-2xl py-6 sm:py-12">
      <GlassCard className="relative overflow-hidden p-6 sm:p-10">
        <div className="pointer-events-none absolute -right-16 -top-20 h-56 w-56 rounded-full bg-nexus-cyan/[0.08] blur-3xl" />
        <div className="relative">
          <AccountDetails auth={auth} resetSupported={resetSupported} isRequestingReset={isRequestingReset} onReset={handlePasswordReset} isSigningOut={isSigningOut} onSignOut={handleSignOut} error={error} notice={notice} />
          {auth.passwordRecoveryResult?.success && <p role="status" className="mt-4 rounded-lg border border-emerald-300/15 bg-emerald-300/[0.06] px-3 py-2.5 text-xs text-emerald-200">{auth.passwordRecoveryResult.message}</p>}
          <button type="button" onClick={() => onNavigate('Dashboard')} className={`${buttonClass} mt-7 border-nexus-cyan/25 bg-nexus-cyan/[0.08] text-nexus-cyan hover:bg-nexus-cyan/[0.14]`}>
            <ArrowLeft size={14} /> Return to workspace
          </button>
        </div>
      </GlassCard>
    </motion.section>
  }

  return <motion.section initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} className="mx-auto grid max-w-5xl gap-6 py-2 sm:py-6 lg:grid-cols-[0.9fr_1.1fr] lg:items-stretch">
    <GlassCard className="relative hidden overflow-hidden p-8 lg:flex lg:flex-col lg:justify-between xl:p-10">
      <div className="pointer-events-none absolute -left-20 top-10 h-64 w-64 rounded-full bg-nexus-purple/[0.13] blur-3xl" />
      <div className="relative">
        <div className="grid h-12 w-12 place-items-center rounded-2xl border border-nexus-cyan/20 bg-nexus-cyan/[0.08] text-nexus-cyan"><Sparkles size={22} /></div>
        <p className="mt-8 text-[10px] font-medium uppercase tracking-[0.24em] text-nexus-cyan">NEXUS identity</p>
        <h1 className="mt-3 max-w-sm text-3xl font-semibold leading-tight tracking-tight text-white xl:text-4xl">Your AI workspace, ready when you are.</h1>
        <p className="mt-4 max-w-sm text-sm leading-6 text-slate-400">Sign in to continue with your account, create a new one, or keep exploring as a guest.</p>
      </div>
      <div className="relative flex items-center gap-2 text-[10px] text-slate-500"><LockKeyhole size={13} className="text-nexus-purple" /> Secure authentication by Supabase</div>
    </GlassCard>

    <GlassCard className="relative overflow-hidden p-5 sm:p-8">
      <div className="pointer-events-none absolute -right-16 -top-24 h-60 w-60 rounded-full bg-nexus-cyan/[0.07] blur-3xl" />
      <div className="relative">
        <div className="mb-6 lg:hidden">
          <span className="grid h-10 w-10 place-items-center rounded-xl border border-nexus-cyan/20 bg-nexus-cyan/[0.08] text-nexus-cyan"><Sparkles size={19} /></span>
          <h1 className="mt-4 text-xl font-semibold text-white">Welcome to NEXUS</h1>
          <p className="mt-1 text-xs leading-5 text-slate-400">Sign in, create an account, or continue as a guest.</p>
        </div>

        {auth.isAuthenticated && <AccountDetails auth={auth} resetSupported={false} isSigningOut={isSigningOut} onSignOut={handleSignOut} error={error} notice={notice} compact />}

        {auth.isAnonymous && <div className="mb-5 rounded-xl border border-amber-300/15 bg-amber-300/[0.06] p-3.5">
          <p className="text-xs font-medium text-amber-100">You’re using a guest session.</p>
          <p className="mt-1 text-[11px] leading-5 text-amber-100/65">Switching to an account will not merge guest data. We’ll ask before submitting your credentials.</p>
        </div>}

        {auth.isAnonymous && <section aria-labelledby="guest-email-link-title" className="mb-5 rounded-xl border border-nexus-cyan/15 bg-nexus-cyan/[0.035] p-4">
          <p className="text-[10px] font-medium uppercase tracking-[0.18em] text-nexus-cyan">Keep this guest identity</p>
          <h2 id="guest-email-link-title" className="mt-1 text-sm font-semibold text-white">Add email and password</h2>
          <p className="mt-1 text-[11px] leading-5 text-slate-400">Verify an email to convert this guest account. NEXUS checks that the same user ID is preserved; no account data is merged.</p>
          {auth.emailGuestLinkResult && !auth.emailGuestLinkResult.verified && <p role={auth.emailGuestLinkResult.success ? 'status' : 'alert'} className={`mt-3 text-xs leading-5 ${auth.emailGuestLinkResult.success ? 'text-emerald-200' : 'text-rose-200'}`}>{auth.emailGuestLinkResult.message}</p>}
          <form className="mt-3 flex flex-col gap-2 sm:flex-row" onSubmit={handleEmailLink}>
            <label htmlFor="guest-link-email" className="sr-only">Email to link to this guest account</label>
            <input id="guest-link-email" type="email" autoComplete="email" inputMode="email" value={guestLinkEmail} onChange={(event) => setGuestLinkEmail(event.target.value)} placeholder="you@example.com" className="min-h-11 min-w-0 flex-1 rounded-xl border border-nexus-border bg-nexus-input/75 px-4 text-sm text-slate-100 outline-none placeholder:text-slate-600 focus:border-nexus-cyan/40 focus:ring-2 focus:ring-nexus-cyan/10" disabled={isLinkingEmail || isSubmitting || isLinkingGoogle} />
            <button type="submit" disabled={isLinkingEmail || isSubmitting || isLinkingGoogle || auth.isLoading} className={`${buttonClass} shrink-0 border-nexus-cyan/20 bg-nexus-cyan/[0.07] text-nexus-cyan hover:bg-nexus-cyan/[0.12]`}>
              {isLinkingEmail ? <LoaderCircle size={14} className="animate-spin" /> : <LockKeyhole size={14} />}
              {isLinkingEmail ? 'Sending...' : 'Verify email'}
            </button>
          </form>
          {emailLinkNotice && <p role="status" className="mt-3 text-xs leading-5 text-emerald-200">{emailLinkNotice}</p>}
        </section>}

        <div role="tablist" aria-label="Authentication options" className="grid grid-cols-2 rounded-xl border border-nexus-subtle bg-black/20 p-1">
          {[['login', 'Sign in'], ['signup', 'Create account']].map(([value, label]) => <button key={value} role="tab" type="button" aria-selected={mode === value} disabled={isStartingGoogle || isLinkingGoogle} onClick={() => { setMode(value); clearFeedback() }} className={`min-h-10 rounded-lg text-xs font-medium transition disabled:opacity-50 ${mode === value ? 'bg-white/[0.09] text-white shadow-sm' : 'text-slate-500 hover:text-slate-300'}`}>{label}</button>)}
        </div>

        <form className="mt-6 space-y-4" onSubmit={handleSubmit} noValidate>
          <div>
            <label htmlFor="auth-email" className="text-[11px] font-medium text-slate-300">Email address</label>
            <input id="auth-email" name="email" type="email" autoComplete="email" inputMode="email" value={email} onChange={(event) => setEmail(event.target.value)} placeholder="you@example.com" className={inputClass} disabled={isSubmitting || isStartingGoogle || isLinkingGoogle} />
          </div>
          <div>
            <label htmlFor="auth-password" className="text-[11px] font-medium text-slate-300">Password</label>
            <div className="relative mt-2">
              <input id="auth-password" name="password" type={showPassword ? 'text' : 'password'} autoComplete={mode === 'login' ? 'current-password' : 'new-password'} value={password} onChange={(event) => setPassword(event.target.value)} placeholder={mode === 'signup' ? 'At least 8 characters' : 'Enter your password'} className={`${inputClass} mt-0 pr-12`} disabled={isSubmitting || isStartingGoogle || isLinkingGoogle} />
              <button type="button" onClick={() => setShowPassword((visible) => !visible)} aria-label={showPassword ? 'Hide password' : 'Show password'} aria-pressed={showPassword} className="absolute inset-y-0 right-1 grid w-10 place-items-center rounded-lg text-slate-500 hover:text-slate-200"><EyeIcon visible={showPassword} /></button>
            </div>
          </div>
          {mode === 'signup' && <div>
            <label htmlFor="auth-confirm-password" className="text-[11px] font-medium text-slate-300">Confirm password</label>
            <div className="relative mt-2">
              <input id="auth-confirm-password" name="confirmPassword" type={showConfirmation ? 'text' : 'password'} autoComplete="new-password" value={confirmPassword} onChange={(event) => setConfirmPassword(event.target.value)} placeholder="Re-enter your password" className={`${inputClass} mt-0 pr-12`} disabled={isSubmitting || isStartingGoogle || isLinkingGoogle} />
              <button type="button" onClick={() => setShowConfirmation((visible) => !visible)} aria-label={showConfirmation ? 'Hide confirmation password' : 'Show confirmation password'} aria-pressed={showConfirmation} className="absolute inset-y-0 right-1 grid w-10 place-items-center rounded-lg text-slate-500 hover:text-slate-200"><EyeIcon visible={showConfirmation} /></button>
            </div>
          </div>}

          {error && <p role="alert" className="rounded-lg border border-rose-300/15 bg-rose-300/[0.06] px-3 py-2.5 text-xs leading-5 text-rose-200">{error}</p>}
          {notice && <p role="status" aria-live="polite" className="rounded-lg border border-emerald-300/15 bg-emerald-300/[0.06] px-3 py-2.5 text-xs leading-5 text-emerald-200">{notice}</p>}

          <button type="submit" disabled={isSubmitting || isStartingGoogle || isLinkingGoogle || auth.isLoading} className={`${buttonClass} w-full border-nexus-purple/30 bg-gradient-to-r from-nexus-purple/20 to-nexus-cyan/[0.08] text-white hover:border-nexus-cyan/30`}>
            {isSubmitting ? <LoaderCircle size={15} className="animate-spin" /> : mode === 'login' ? <UserRound size={15} /> : <UserRoundPlus size={15} />}
            {isSubmitting ? 'Please wait...' : mode === 'login' ? 'Sign in' : 'Create account'}
          </button>
        </form>

        <button type="button" onClick={handleGoogleClick} disabled={isStartingGoogle || isLinkingGoogle || isSubmitting || auth.isLoading || isStartingGuest} className={`${buttonClass} mt-4 w-full border-nexus-border bg-nexus-panel text-slate-100 hover:bg-nexus-hover`}>
          {isStartingGoogle ? <LoaderCircle size={15} className="animate-spin" /> : <span aria-hidden="true" className="grid h-5 w-5 place-items-center rounded-full bg-white text-[13px] font-bold text-[#4285F4]">G</span>}
          {isStartingGoogle ? 'Connecting to Google...' : 'Continue with Google'}
        </button>

        {auth.isAnonymous && <button type="button" onClick={handleLinkGoogleClick} disabled={isLinkingGoogle || isStartingGoogle || isSubmitting || auth.isLoading || isStartingGuest} className={`${buttonClass} mt-2 w-full border-nexus-cyan/20 bg-nexus-cyan/[0.055] text-nexus-cyan hover:bg-nexus-cyan/[0.1]`}>
          {isLinkingGoogle ? <LoaderCircle size={15} className="animate-spin" /> : <span aria-hidden="true" className="grid h-5 w-5 place-items-center rounded-full bg-white text-[13px] font-bold text-[#4285F4]">G</span>}
          {isLinkingGoogle ? 'Linking Google account...' : 'Link Google to Guest Account'}
        </button>}

        <div className="my-5 flex items-center gap-3 text-[9px] uppercase tracking-[0.18em] text-slate-600"><span className="h-px flex-1 bg-white/[0.07]" />or<span className="h-px flex-1 bg-white/[0.07]" /></div>
        <button type="button" onClick={continueAsGuest} disabled={isStartingGuest || isSubmitting || isStartingGoogle || isLinkingGoogle || auth.isLoading} className={`${buttonClass} w-full border-nexus-border bg-white/[0.025] text-slate-300 hover:bg-white/[0.06]`}>
          {isStartingGuest ? <LoaderCircle size={14} className="animate-spin" /> : <ArrowLeft size={14} />}
          {isStartingGuest ? 'Opening guest workspace...' : auth.isAuthenticated ? 'Return to workspace' : 'Continue as guest'}
        </button>
        {supabaseConfigurationError && <p role="status" className="mt-4 text-center text-[10px] leading-5 text-amber-200/75">Authentication is not configured yet. Add the Supabase settings to the local environment and restart Vite.</p>}

        <AnimatePresence>
          {pendingSwitch && <motion.div ref={guestSwitchDialogRef} role="dialog" aria-modal="true" aria-labelledby="guest-switch-title" tabIndex={-1} className="absolute inset-0 z-20 flex items-center justify-center rounded-2xl bg-nexus-background/95 p-4 backdrop-blur-sm" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>
            <div className="w-full max-w-sm rounded-2xl border border-amber-200/15 bg-nexus-elevated p-5 shadow-2xl sm:p-6">
              <div className="grid h-10 w-10 place-items-center rounded-xl border border-amber-200/15 bg-amber-200/[0.06] text-amber-100"><UserRound size={18} /></div>
              <h2 id="guest-switch-title" className="mt-4 text-base font-semibold text-white">Switch from guest session?</h2>
              <p className="mt-2 text-xs leading-5 text-slate-400">Continuing will {pendingSwitch.mode === 'google' ? 'redirect you to Google to sign in' : `submit your ${pendingSwitch.mode === 'login' ? 'sign-in' : 'sign-up'} request`}. It may replace this guest session. Guest data will not be merged into the account.</p>
              <div className="mt-5 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
                <button ref={stayGuestButtonRef} type="button" onClick={cancelGuestSwitch} className={`${buttonClass} border-nexus-border bg-white/[0.025] text-slate-300 hover:bg-white/[0.07]`}>Stay as guest</button>
                <button type="button" onClick={confirmGuestSwitch} disabled={isSubmitting || isStartingGoogle} className={`${buttonClass} border-amber-200/20 bg-amber-200/[0.1] text-amber-50 hover:bg-amber-200/[0.16]`}>{isSubmitting || isStartingGoogle ? 'Please wait...' : pendingSwitch.mode === 'google' ? 'Continue to Google' : 'Continue'} </button>
              </div>
            </div>
          </motion.div>}
        </AnimatePresence>
      </div>
    </GlassCard>
  </motion.section>
}

function AccountDetails({ auth, resetSupported, isRequestingReset = false, onReset, isSigningOut, onSignOut, error, notice, compact = false }) {
  const user = auth.user
  const metadata = user?.user_metadata ?? {}
  const displayName = typeof metadata.full_name === 'string' && metadata.full_name.trim()
    ? metadata.full_name.trim()
    : typeof metadata.name === 'string' && metadata.name.trim()
      ? metadata.name.trim()
      : null
  const accountType = getAccountIdentityInfo(user, auth.isAnonymous).label
  return <section aria-labelledby="account-details-title" className={`${compact ? 'mb-5' : ''} rounded-2xl border border-nexus-subtle bg-black/[0.12] p-4 sm:p-5`}>
    <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
      <div className="min-w-0 flex-1">
        <p className="text-[10px] font-medium uppercase tracking-[0.18em] text-nexus-cyan/75">Account details</p>
        <h2 id="account-details-title" className="mt-1 text-sm font-semibold text-white">{displayName || 'Your NEXUS account'}</h2>
        <dl className="mt-3 grid grid-cols-1 gap-3 text-xs sm:grid-cols-2">
          <div><dt className="text-[9px] text-slate-600">Email</dt><dd className="mt-1 break-all text-slate-300">{user?.email || 'No email attached'}</dd></div>
          <div><dt className="text-[9px] text-slate-600">Account type</dt><dd className="mt-1 text-slate-300">{accountType}</dd></div>
          <div className="sm:col-span-2"><dt className="text-[9px] text-slate-600">User ID</dt><dd className="mt-1 break-all font-mono text-[10px] text-slate-500">{user?.id || 'Unavailable'}</dd></div>
        </dl>
      </div>
      <button type="button" onClick={onSignOut} disabled={isSigningOut} className={`${buttonClass} shrink-0 border-nexus-border bg-white/[0.025] text-slate-300 hover:bg-white/[0.07]`}>
        {isSigningOut ? <LoaderCircle size={14} className="animate-spin" /> : <LogOut size={14} />}
        {isSigningOut ? 'Signing out…' : 'Sign out'}
      </button>
    </div>
    <div className="mt-4 border-t border-nexus-subtle pt-4">
      {!compact && (resetSupported
        ? <button type="button" onClick={onReset} disabled={isRequestingReset} className={`${buttonClass} border-nexus-cyan/20 bg-nexus-cyan/[0.055] text-nexus-cyan`}>
          {isRequestingReset ? <LoaderCircle size={14} className="animate-spin" /> : <MailCheck size={14} />}
          {isRequestingReset ? 'Requesting reset…' : 'Send password reset email'}
        </button>
        : <p className="text-[10px] leading-5 text-slate-500">Password reset is unavailable for this identity type.</p>)}
      {!compact && <div className="mt-4 grid grid-cols-1 gap-3 text-[10px] leading-5 text-slate-500 sm:grid-cols-2">
        <p><span className="text-slate-400">Account deletion:</span> unavailable. NEXUS does not have a secure account-deletion service.</p>
        <p><span className="text-slate-400">Data export:</span> unavailable. NEXUS cannot yet produce a complete export across browser and server storage.</p>
      </div>}
      {compact && <p className="mt-3 text-[9px] leading-4 text-slate-600">Account deletion and complete data export are not supported in NEXUS.</p>}
    </div>
    {error && <p role="alert" className="mt-3 text-xs text-rose-200">{error}</p>}
    {notice && <p role="status" className="mt-3 text-xs text-emerald-200">{notice}</p>}
  </section>
}

function EyeIcon({ visible }) {
  return visible ? <EyeOff size={15} aria-hidden="true" /> : <Eye size={15} aria-hidden="true" />
}
