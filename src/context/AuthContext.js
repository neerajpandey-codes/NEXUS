import { createContext, createElement, useCallback, useContext, useEffect, useRef, useState } from 'react'
import { initialSupabaseCallbackUrl, supabase, supabaseConfigurationError } from '../lib/supabase.js'
import {
  cancelPendingGoogleGuestLink,
  createEmailGuestLinkAction,
  createEmailGuestPasswordAction,
  createGoogleGuestLinkAction,
  processEmailGuestLinkCallback,
  processGoogleGuestLinkCallback,
  restoreVerifiedEmailGuestConversion,
} from '../lib/authForms.js'

export const initialAuthState = Object.freeze({
  session: null,
  user: null,
  userId: null,
  isAnonymous: false,
  isAuthenticated: false,
  isLoading: true,
  error: null,
  googleGuestLinkResult: null,
  emailGuestLinkResult: null,
  isPasswordRecovery: false,
  passwordRecoveryResult: null,
  signOutResult: null,
})

const GUEST_SIGN_IN_ERROR = 'Unable to start a guest session. Please try again.'
const GUEST_SIGN_IN_DISABLED_ERROR = 'Guest access is not enabled for this project.'
const SUPABASE_UNAVAILABLE_ERROR = 'Guest access is unavailable because authentication is not configured.'

export const AuthContext = createContext(initialAuthState)

function stateFromSession(session, error = null) {
  const user = session?.user ?? null
  return {
    session: session ?? null,
    user,
    userId: user?.id ?? null,
    isAnonymous: user
      ? (typeof user.is_anonymous === 'boolean' ? user.is_anonymous : null)
      : false,
    isAuthenticated: Boolean(session && user),
    isLoading: false,
    error,
  }
}

function safeGuestSignInError(error) {
  const code = typeof error?.code === 'string' ? error.code.toLowerCase() : ''
  const message = typeof error?.message === 'string' ? error.message.toLowerCase() : ''
  if (
    code.includes('anonymous_provider_disabled')
    || message.includes('anonymous sign-ins are disabled')
    || message.includes('anonymous sign-in is disabled')
    || message.includes('anonymous provider is disabled')
  ) {
    return GUEST_SIGN_IN_DISABLED_ERROR
  }
  return GUEST_SIGN_IN_ERROR
}

/**
 * Owns session restoration and auth-event subscription independently of React,
 * making the lifecycle deterministic and straightforward to test.
 */
export function createAuthStateController(client, configurationError = null, callbackOptions = {}) {
  let state = initialAuthState
  let subscription = null
  let started = false
  let stopped = false
  let receivedAuthEvent = false
  let restorePromise = null
  let guestSignInPromise = null
  let signOutPromise = null
  let profileUpdatePromise = null
  let passwordRecoveryPromise = null
  let passwordRecoveryActive = false
  let callbackProcessed = false
  let pageShowHandler = null
  const linkGoogleGuestAction = createGoogleGuestLinkAction(client)
  const emailActionOptions = {
    storage: callbackOptions.storage ?? null,
    lockManager: callbackOptions.lockManager,
    ttlMs: callbackOptions.emailLinkTtlMs,
  }
  const linkEmailGuestAction = createEmailGuestLinkAction(
    client,
    undefined,
    emailActionOptions.storage,
    undefined,
    { lockManager: emailActionOptions.lockManager, ttlMs: emailActionOptions.ttlMs },
  )
  const emailGuestPasswordAction = createEmailGuestPasswordAction(client, emailActionOptions)
  const listeners = new Set()

  const publish = (nextState) => {
    if (stopped) return
    if (nextState.googleGuestLinkResult === undefined) {
      nextState = { ...nextState, googleGuestLinkResult: state.googleGuestLinkResult ?? null }
    }
    if (nextState.emailGuestLinkResult === undefined) {
      nextState = { ...nextState, emailGuestLinkResult: state.emailGuestLinkResult ?? null }
    }
    if (nextState.isPasswordRecovery === undefined) {
      nextState = { ...nextState, isPasswordRecovery: state.isPasswordRecovery ?? false }
    }
    if (nextState.passwordRecoveryResult === undefined) {
      nextState = { ...nextState, passwordRecoveryResult: state.passwordRecoveryResult ?? null }
    }
    if (nextState.signOutResult === undefined) {
      nextState = { ...nextState, signOutResult: state.signOutResult ?? null }
    }
    state = nextState
    listeners.forEach((listener) => listener(state))
  }

  return {
    getSnapshot: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    start() {
      if (started) return
      started = true

      if (!client?.auth) {
        publish(stateFromSession(null, configurationError || 'Supabase authentication is unavailable.'))
        return
      }

      try {
        const result = client.auth.onAuthStateChange((event, session) => {
          receivedAuthEvent = true
          if (event === 'PASSWORD_RECOVERY') passwordRecoveryActive = true
          if (event === 'SIGNED_OUT') passwordRecoveryActive = false
          const signedOut = event === 'SIGNED_OUT'
          const identityChanged = (session?.user?.id ?? null) !== (state.userId ?? null)
          publish({
            ...stateFromSession(session),
            isPasswordRecovery: passwordRecoveryActive,
            ...(signedOut ? {
              googleGuestLinkResult: null,
              emailGuestLinkResult: null,
              passwordRecoveryResult: null,
              signOutResult: null,
            } : {}),
            ...(identityChanged && !signedOut && event !== 'PASSWORD_RECOVERY' ? {
              googleGuestLinkResult: null,
              emailGuestLinkResult: null,
              passwordRecoveryResult: null,
              signOutResult: null,
            } : {}),
          })
        })
        subscription = result?.data?.subscription ?? null
      } catch {
        publish(stateFromSession(null, 'Unable to subscribe to Supabase authentication changes.'))
        return
      }

      restorePromise = Promise.resolve()
        .then(() => client.auth.getSession())
        .then(async ({ data, error } = {}) => {
          // An auth event that arrived while getSession was pending is newer.
          if (!receivedAuthEvent && !stopped) {
            publish(stateFromSession(
              error ? null : data?.session ?? null,
              error ? 'Unable to restore the saved authentication session.' : null,
            ))
          }
          if (stopped || callbackProcessed) return
          callbackProcessed = true
          let callbackUrl
          let result
          try {
            callbackUrl = typeof callbackOptions.callbackUrl === 'function'
              ? callbackOptions.callbackUrl()
              : callbackOptions.callbackUrl ?? initialSupabaseCallbackUrl
            result = await processGoogleGuestLinkCallback({
              client,
              authState: state,
              callbackUrl,
              storage: callbackOptions.storage ?? null,
            })
          } catch {
            result = { pending: true, success: false, error: 'Google linking callback could not be processed safely. Your guest session remains unchanged.' }
          }
          if (!stopped && result.pending && !result.waiting) {
            clearConsumedCallbackUrl(callbackUrl)
            publish({
              ...state,
              googleGuestLinkResult: {
                success: result.success === true,
                message: result.success
                  ? 'Google is linked to this guest account. Your NEXUS user ID is unchanged.'
                  : result.error || 'Google could not be linked. Your guest session remains unchanged.',
              },
            })
          }
          let emailResult
          try {
            emailResult = await processEmailGuestLinkCallback({
              client,
              authState: state,
              callbackUrl,
              storage: callbackOptions.storage ?? null,
              lockManager: callbackOptions.lockManager,
              ttlMs: callbackOptions.emailLinkTtlMs,
            })
          } catch {
            emailResult = { pending: true, error: 'Email verification callback could not be processed safely. Your guest session remains unchanged.' }
          }
          if (!stopped && emailResult?.pending && !emailResult.waiting) {
            clearConsumedCallbackUrl(callbackUrl)
          }
          let restoredEmailState
          try {
            restoredEmailState = await restoreVerifiedEmailGuestConversion({
              client,
              authState: state,
              storage: callbackOptions.storage ?? null,
              lockManager: callbackOptions.lockManager,
              ttlMs: callbackOptions.emailLinkTtlMs,
            })
          } catch {
            restoredEmailState = { error: 'Email verification state could not be restored safely. Password setup remains locked.' }
          }
          const verifiedEmailState = restoredEmailState?.verified ? restoredEmailState : emailResult?.verified ? emailResult : null
          if (!stopped && verifiedEmailState?.verified) {
            emailGuestPasswordAction.setVerifiedIdentity({
              userId: verifiedEmailState.userId,
              email: verifiedEmailState.email,
              nonce: verifiedEmailState.nonce,
            })
            publish({ ...state, emailGuestLinkResult: {
              success: true,
              verified: true,
              email: verifiedEmailState.email,
              message: 'Email verified for this guest account. Set a password to finish securing it.',
            } })
          } else if (!stopped && (emailResult?.error || restoredEmailState?.error || restoredEmailState?.waitingVerification)) {
            const isWaiting = restoredEmailState?.waitingVerification === true
            publish({ ...state, emailGuestLinkResult: {
              success: isWaiting,
              pending: isWaiting,
              verified: false,
              email: restoredEmailState?.email,
              message: isWaiting
                ? `Waiting for email verification${restoredEmailState.email ? ` for ${restoredEmailState.email}` : ''}. Your guest session is unchanged.`
                : emailResult?.error || restoredEmailState?.error,
            } })
          }
        })
        .catch(() => {
          if (!receivedAuthEvent && !stopped) {
            publish(stateFromSession(null, 'Unable to restore the saved authentication session.'))
          }
        })
      if (typeof window !== 'undefined') {
        pageShowHandler = (event) => {
          if (!event.persisted || stopped) return
          const result = cancelPendingGoogleGuestLink()
          if (result.cancelled || result.error) {
            publish({
              ...state,
              googleGuestLinkResult: {
                success: false,
                message: result.cancelled
                  ? 'Google linking was cancelled. Your guest session is unchanged.'
                  : result.error,
              },
            })
          }
        }
        window.addEventListener('pageshow', pageShowHandler)
      }
      return restorePromise
    },
    signInAsGuest() {
      if (state.session) {
        return Promise.resolve({ session: state.session, error: null, alreadyAuthenticated: true })
      }
      if (guestSignInPromise) return guestSignInPromise

      const signIn = async () => {
        if (state.isLoading && restorePromise) await restorePromise
        if (state.session) {
          return { session: state.session, error: null, alreadyAuthenticated: true }
        }
        if (stopped || !client?.auth?.signInAnonymously) {
          const message = configurationError ? SUPABASE_UNAVAILABLE_ERROR : GUEST_SIGN_IN_ERROR
          publish(stateFromSession(null, message))
          return { session: null, error: message }
        }

        publish({ ...state, isLoading: true, error: null })
        try {
          const { data, error } = await client.auth.signInAnonymously()
          if (error) {
            const message = safeGuestSignInError(error)
            publish(stateFromSession(state.session, message))
            return { session: state.session, error: message }
          }

          // Supabase emits SIGNED_IN through the existing subscription. Use its
          // snapshot as the primary state source, with response data as fallback.
          const session = state.session ?? data?.session ?? null
          if (!session) {
            const message = GUEST_SIGN_IN_ERROR
            publish(stateFromSession(null, message))
            return { session: null, error: message }
          }
          if (!receivedAuthEvent && session) publish(stateFromSession(session))
          return { session, error: null, alreadyAuthenticated: false }
        } catch {
          const message = GUEST_SIGN_IN_ERROR
          publish(stateFromSession(state.session, message))
          return { session: state.session, error: message }
        }
      }

      const request = signIn()
      guestSignInPromise = request.finally(() => {
        guestSignInPromise = null
      })
      return guestSignInPromise
    },
    signOut() {
      if (signOutPromise) return signOutPromise
      if (typeof client?.auth?.signOut !== 'function') {
        return Promise.resolve({ error: 'Sign out is unavailable. Please try again.' })
      }
      const request = (async () => {
        try {
          const { error } = await client.auth.signOut()
          if (error) return { error: 'NEXUS could not sign you out. Your session is unchanged.' }
          passwordRecoveryActive = false
          publish({
            ...stateFromSession(null),
            googleGuestLinkResult: null,
            emailGuestLinkResult: null,
            isPasswordRecovery: false,
            passwordRecoveryResult: null,
            signOutResult: { success: true, message: 'You are signed out. Your saved data has not been deleted.' },
          })
          return { success: true }
        } catch {
          return { error: 'NEXUS could not sign you out. Your session is unchanged.' }
        }
      })()
      signOutPromise = request.finally(() => { signOutPromise = null })
      return signOutPromise
    },
    updateProfileName(value) {
      const displayName = typeof value === 'string' ? value.trim() : ''
      if (!displayName || displayName.length > 80 || /[\u0000-\u001f\u007f]/.test(displayName)) {
        return Promise.resolve({ error: 'Enter a display name with 1 to 80 characters.' })
      }
      if (!state.session || !state.userId || typeof client?.auth?.updateUser !== 'function') {
        return Promise.resolve({ error: 'Sign in to update your profile name.' })
      }
      if (profileUpdatePromise) return profileUpdatePromise
      const originalUserId = state.userId
      const request = (async () => {
        try {
          const { data, error } = await client.auth.updateUser({ data: { full_name: displayName } })
          if (error) return { error: 'Your profile name could not be updated. Please try again.' }
          if (state.userId !== originalUserId || data?.user?.id !== originalUserId) {
            return { error: 'The account session changed. Please try again.' }
          }
          const nextSession = { ...state.session, user: data.user }
          publish({ ...state, session: nextSession, user: data.user })
          return { success: true, displayName }
        } catch {
          return { error: 'Your profile name could not be updated. Please try again.' }
        }
      })()
      profileUpdatePromise = request.finally(() => { profileUpdatePromise = null })
      return profileUpdatePromise
    },
    completePasswordRecovery(password) {
      if (passwordRecoveryPromise) return passwordRecoveryPromise
      if (!passwordRecoveryActive || !state.session || state.isAnonymous !== false || typeof client?.auth?.updateUser !== 'function') {
        return Promise.resolve({ error: 'Open a valid password recovery link before setting a new password.' })
      }
      if (typeof password !== 'string' || password.length < 8) {
        return Promise.resolve({ error: 'Use a password with at least 8 characters.' })
      }
      const originalUserId = state.userId
      const request = (async () => {
        try {
          const { error } = await client.auth.updateUser({ password })
          if (error) {
            const code = typeof error.code === 'string' ? error.code.toLowerCase() : ''
            const message = typeof error.message === 'string' ? error.message.toLowerCase() : ''
            if (/weak_password|password should be|password is too short/.test(`${code} ${message}`)) {
              return { error: 'Choose a stronger password and try again.' }
            }
            return { error: 'The password could not be updated. Please try again.' }
          }
          if (state.userId !== originalUserId || !state.session) {
            return { error: 'The account session changed. Reopen the recovery link and try again.' }
          }
          passwordRecoveryActive = false
          publish({
            ...state,
            isPasswordRecovery: false,
            passwordRecoveryResult: { success: true, message: 'Your password has been updated.' },
          })
          return { success: true }
        } catch {
          return { error: 'The password could not be updated. Please try again.' }
        }
      })()
      passwordRecoveryPromise = request.finally(() => { passwordRecoveryPromise = null })
      return passwordRecoveryPromise
    },
    linkGoogleGuest() {
      if (stopped) {
        return Promise.resolve({ error: 'Google account linking is unavailable. Please try again.' })
      }
      return linkGoogleGuestAction()
    },
    linkEmailGuest(email) {
      if (stopped) return Promise.resolve({ error: 'Email account linking is unavailable. Please try again.' })
      return linkEmailGuestAction(email).then((result) => {
        if (!stopped && result?.verificationSent) {
          publish({ ...state, emailGuestLinkResult: {
            success: true,
            pending: true,
            email: result.email,
            message: `Verification email sent to ${result.email}. Open it in this browser to keep your guest session.`,
          } })
        }
        return result
      })
    },
    setEmailGuestPassword(password) {
      if (stopped) return Promise.resolve({ error: 'Password setup is unavailable. Please try again.' })
      return emailGuestPasswordAction.submit(password).then((result) => {
        if (!stopped && result?.success) {
          publish({ ...state, emailGuestLinkResult: {
            success: true,
            verified: false,
            completed: true,
            email: state.emailGuestLinkResult?.email,
            message: 'Your guest account is now secured with email and password. Your NEXUS user ID is unchanged.',
          } })
        }
        return result
      })
    },
    stop() {
      if (stopped) return
      stopped = true
      if (pageShowHandler && typeof window !== 'undefined') {
        window.removeEventListener('pageshow', pageShowHandler)
        pageShowHandler = null
      }
      subscription?.unsubscribe?.()
      subscription = null
      listeners.clear()
    },
  }
}

function clearConsumedCallbackUrl(callbackUrl) {
  if (typeof window === 'undefined' || !callbackUrl) return
  try {
    const captured = new URL(callbackUrl)
    if (!captured.searchParams.has('nexus_google_link') && !captured.hash.includes('nexus_google_link')
      && !captured.searchParams.has('nexus_email_link') && !captured.hash.includes('nexus_email_link')) return
    const current = new URL(window.location.href)
    for (const key of ['nexus_google_link', 'nexus_email_link', 'code', 'error', 'error_code', 'error_description']) {
      current.searchParams.delete(key)
    }
    const hash = new URLSearchParams(current.hash.replace(/^#/, ''))
    for (const key of ['nexus_google_link', 'nexus_email_link', 'code', 'error', 'error_code', 'error_description']) hash.delete(key)
    current.hash = hash.toString()
    window.history.replaceState(window.history.state, '', `${current.pathname}${current.search}${current.hash}`)
  } catch {
    // URL cleanup is best-effort; callback state and result validation are not.
  }
}

export function AuthProvider({ children, client = supabase }) {
  const [authState, setAuthState] = useState(initialAuthState)
  const controllerRef = useRef(null)

  useEffect(() => {
    const controller = createAuthStateController(client, supabaseConfigurationError)
    controllerRef.current = controller
    const unsubscribe = controller.subscribe(setAuthState)
    setAuthState(controller.getSnapshot())
    controller.start()

    return () => {
      unsubscribe()
      controller.stop()
      if (controllerRef.current === controller) controllerRef.current = null
    }
  }, [client])

  const signInAsGuest = useCallback(() => {
    if (controllerRef.current) return controllerRef.current.signInAsGuest()
    const message = supabaseConfigurationError
      ? SUPABASE_UNAVAILABLE_ERROR
      : 'Authentication is still initializing. Please try again.'
    return Promise.resolve({ session: authState.session, error: message })
  }, [authState.session])

  const signOut = useCallback(() => {
    if (controllerRef.current) return controllerRef.current.signOut()
    return Promise.resolve({ error: 'Authentication is still initializing. Please try again.' })
  }, [])

  const updateProfileName = useCallback((value) => {
    if (controllerRef.current) return controllerRef.current.updateProfileName(value)
    return Promise.resolve({ error: 'Authentication is still initializing. Please try again.' })
  }, [])

  const completePasswordRecovery = useCallback((password) => {
    if (controllerRef.current) return controllerRef.current.completePasswordRecovery(password)
    return Promise.resolve({ error: 'Authentication is still initializing. Please try again.' })
  }, [])

  const linkGoogleGuest = useCallback(() => {
    if (controllerRef.current) return controllerRef.current.linkGoogleGuest()
    return Promise.resolve({ error: 'Authentication is still initializing. Please try again.' })
  }, [])

  const linkEmailGuest = useCallback((email) => {
    if (controllerRef.current) return controllerRef.current.linkEmailGuest(email)
    return Promise.resolve({ error: 'Authentication is still initializing. Please try again.' })
  }, [])

  const setEmailGuestPassword = useCallback((password) => {
    if (controllerRef.current) return controllerRef.current.setEmailGuestPassword(password)
    return Promise.resolve({ error: 'Authentication is still initializing. Please try again.' })
  }, [])

  return createElement(AuthContext.Provider, {
    value: { ...authState, signInAsGuest, signOut, updateProfileName, completePasswordRecovery, linkGoogleGuest, linkEmailGuest, setEmailGuestPassword },
  }, children)
}

export function useAuth() {
  return useContext(AuthContext)
}
