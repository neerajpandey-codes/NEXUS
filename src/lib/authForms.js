export function validateAuthForm(mode, { email = '', password = '', confirmPassword = '' } = {}) {
  const normalizedEmail = email.trim()
  if (!normalizedEmail) return { valid: false, error: 'Enter your email address.' }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
    return { valid: false, error: 'Enter a valid email address.' }
  }
  if (!password) return { valid: false, error: 'Enter your password.' }
  if (mode === 'signup') {
    if (password.length < 8) return { valid: false, error: 'Use a password with at least 8 characters.' }
    if (password !== confirmPassword) return { valid: false, error: 'The passwords do not match.' }
  } else if (mode !== 'login') {
    return { valid: false, error: 'Choose login or sign up to continue.' }
  }
  return { valid: true, value: { email: normalizedEmail, password } }
}

export function safeAuthError(error, mode) {
  const code = typeof error?.code === 'string' ? error.code.toLowerCase() : ''
  const message = typeof error?.message === 'string' ? error.message.toLowerCase() : ''
  const combined = `${code} ${message}`

  if (/invalid_login_credentials|invalid login credentials|email or password is incorrect/.test(combined)) {
    // Generic on purpose (no account enumeration): a Google-created
    // account has no password, so guide to the Google button too.
    return 'Email or password is incorrect. If you signed up with Google, use “Continue with Google” below instead.'
  }
  if (/email_not_confirmed|email not confirmed/.test(combined)) {
    return 'Confirm your email address before signing in.'
  }
  if (/user_already_exists|user already registered|already been registered/.test(combined)) {
    return 'An account with this email already exists. Try signing in instead.'
  }
  if (/weak_password|password should be|password is too short/.test(combined)) {
    return 'Choose a stronger password and try again.'
  }
  if (/signup_disabled|signups not allowed|signup is disabled/.test(combined)) {
    return 'New account registration is currently unavailable.'
  }
  if (/rate limit|too many requests|over_email_send_rate_limit/.test(combined)) {
    return 'Too many attempts. Wait a little while and try again.'
  }
  return mode === 'signup'
    ? 'We could not create your account right now. Please try again.'
    : 'We could not sign you in right now. Please check your details and try again.'
}

export function getAccountIdentityInfo(user, isAnonymous = false) {
  if (isAnonymous === true) return { label: 'Guest session', hasGoogle: false, hasEmailPassword: false }
  const providers = new Set()
  const metadata = user?.app_metadata
  if (typeof metadata?.provider === 'string') providers.add(metadata.provider.toLowerCase())
  if (Array.isArray(metadata?.providers)) {
    metadata.providers.forEach((provider) => {
      if (typeof provider === 'string') providers.add(provider.toLowerCase())
    })
  }
  if (Array.isArray(user?.identities)) {
    user.identities.forEach((identity) => {
      if (typeof identity?.provider === 'string') providers.add(identity.provider.toLowerCase())
    })
  }
  const hasGoogle = providers.has('google')
  const hasEmailPassword = providers.has('email')
  const label = hasGoogle && hasEmailPassword
    ? 'Google and email/password'
    : hasGoogle
      ? 'Google account'
      : hasEmailPassword
        ? 'Email/password account'
        : 'Account type unavailable'
  return { label, hasGoogle, hasEmailPassword }
}

export function createPasswordResetAction(client, getRedirectTo = () => globalThis.window?.location?.origin) {
  return async function requestPasswordReset(emailInput) {
    const email = typeof emailInput === 'string' ? emailInput.trim() : ''
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return { error: 'A valid email address is not available for password reset.' }
    }
    const auth = client?.auth
    if (typeof auth?.resetPasswordForEmail !== 'function') {
      return { error: 'Password reset is unavailable. Check the Supabase configuration and try again.' }
    }
    let redirectTo
    try { redirectTo = getRedirectTo() } catch { redirectTo = null }
    if (typeof redirectTo !== 'string' || !redirectTo) {
      return { error: 'Password reset is unavailable because the application redirect URL is missing.' }
    }
    try {
      const { error } = await auth.resetPasswordForEmail(email, { redirectTo })
      if (error) {
        const code = typeof error.code === 'string' ? error.code.toLowerCase() : ''
        const message = typeof error.message === 'string' ? error.message.toLowerCase() : ''
        if (/rate limit|too many requests|over_email_send_rate_limit/.test(`${code} ${message}`)) {
          return { error: 'Too many password reset requests. Wait a little while and try again.' }
        }
        return { error: 'Password reset could not be requested. Please try again.' }
      }
      return { success: true, message: 'If this account can reset a password, instructions will be sent to its email address.' }
    } catch {
      return { error: 'Password reset could not be requested. Please try again.' }
    }
  }
}

export function safeOAuthError(error) {
  const code = typeof error?.code === 'string' ? error.code.toLowerCase() : ''
  const message = typeof error?.message === 'string' ? error.message.toLowerCase() : ''
  if (
    code.includes('access_denied')
    || code.includes('cancel')
    || message.includes('access_denied')
    || message.includes('access denied')
    || message.includes('cancelled')
    || message.includes('canceled')
    || message.includes('user denied')
  ) {
    return 'Google sign-in was cancelled. Your current session is unchanged.'
  }
  return 'Google sign-in could not be completed. Please try again.'
}

const GOOGLE_GUEST_LINK_KEY = 'nexus:google-guest-link:pending'
const GOOGLE_GUEST_LINK_PARAM = 'nexus_google_link'
const GOOGLE_GUEST_LINK_TTL_MS = 10 * 60 * 1000
const GOOGLE_GUEST_LINK_ERROR = 'Google could not be linked to this guest session. Your guest session remains unchanged.'
const googleGuestCallbackPromises = new Map()
const googleGuestLinkStartLocks = new WeakSet()

const EMAIL_GUEST_LINK_KEY = 'nexus:email-guest-link:pending'
const EMAIL_GUEST_LINK_PARAM = 'nexus_email_link'
const DEFAULT_SUPABASE_EMAIL_LINK_EXPIRY_SECONDS = 60 * 60
const EMAIL_LINK_EXPIRY_MARGIN_SECONDS = 5 * 60
const DEFAULT_EMAIL_GUEST_LINK_TTL_SECONDS = 90 * 60
// Keep configuration generous while ensuring malformed/extreme values cannot
// overflow the millisecond conversion or make local state effectively eternal.
const MAX_EMAIL_LINK_TTL_SECONDS = 30 * 24 * 60 * 60
export function resolveEmailGuestLinkTtlMs(environment = import.meta.env ?? {}) {
  const parsePositiveSeconds = (value, fallback) => {
    const parsed = Number(value)
    return Number.isFinite(parsed) && parsed > 0 && parsed <= MAX_EMAIL_LINK_TTL_SECONDS
      ? Math.ceil(parsed)
      : fallback
  }
  const providerExpiry = parsePositiveSeconds(
    environment.VITE_SUPABASE_EMAIL_LINK_EXPIRY_SECONDS,
    DEFAULT_SUPABASE_EMAIL_LINK_EXPIRY_SECONDS,
  )
  const configuredLocalTtl = parsePositiveSeconds(
    environment.VITE_NEXUS_EMAIL_LINK_TTL_SECONDS,
    DEFAULT_EMAIL_GUEST_LINK_TTL_SECONDS,
  )
  const ttlSeconds = Math.max(configuredLocalTtl, providerExpiry + EMAIL_LINK_EXPIRY_MARGIN_SECONDS)
  const ttlMs = ttlSeconds * 1000
  return Number.isSafeInteger(ttlMs) ? ttlMs : DEFAULT_EMAIL_GUEST_LINK_TTL_SECONDS * 1000
}
const EMAIL_GUEST_LINK_TTL_MS = resolveEmailGuestLinkTtlMs()
const EMAIL_GUEST_LINK_ERROR = 'Email could not be linked to this guest session. Your guest session remains unchanged.'
const emailGuestCallbackPromises = new Map()
const emailGuestLinkStartLocks = new WeakSet()

function validPendingRecord(record, now, requireEmail = false, ttlMs = EMAIL_GUEST_LINK_TTL_MS) {
  return isUuid(record?.userId)
    && isUuid(record?.nonce)
    && Number.isFinite(record?.createdAt)
    && now - record.createdAt <= ttlMs
    && record.createdAt <= now + 60_000
    && (!requireEmail || (typeof record.email === 'string' && record.email.length > 3))
}

function validVerifiedRecord(record, now, ttlMs = EMAIL_GUEST_LINK_TTL_MS) {
  return isUuid(record?.userId)
    && isUuid(record?.nonce)
    && typeof record?.email === 'string'
    && record.email.length > 3
    && Number.isFinite(record.createdAt)
    && record.createdAt <= now + 60_000
    && record.status === 'email_verified'
    && Number.isFinite(record.verifiedAt)
    && now - record.verifiedAt <= ttlMs
    && record.verifiedAt <= now + 60_000
}

async function withEmailGuestLock(lockManager, operation) {
  if (typeof lockManager?.request !== 'function') {
    return { acquired: false, error: 'This browser cannot safely coordinate email linking across tabs. Use a browser with Web Locks support and try again.' }
  }
  try {
    let acquired = false
    let value
    await lockManager.request('nexus:email-guest-link:storage', { mode: 'exclusive' }, async (lock) => {
      if (!lock) return
      acquired = true
      value = await operation()
    })
    return acquired ? { acquired: true, value } : { acquired: false, error: 'Email linking could not acquire a safe cross-tab lock.' }
  } catch {
    return { acquired: false, error: 'Email linking could not acquire a safe cross-tab lock. Your guest session is unchanged.' }
  }
}

function emailLinkError(error) {
  const code = typeof error?.code === 'string' ? error.code.toLowerCase() : ''
  const message = typeof error?.message === 'string' ? error.message.toLowerCase() : ''
  if (/email_exists|user_already_exists|identity_already_exists|already registered|already exists/.test(`${code} ${message}`)) {
    return 'That email is already associated with an account. Sign in to that account separately; your guest data was not merged.'
  }
  if (/rate limit|too many requests|over_email_send_rate_limit/.test(`${code} ${message}`)) {
    return 'Too many verification requests. Wait a little while and try again.'
  }
  return EMAIL_GUEST_LINK_ERROR
}

function removePendingEmailLink(storage, expectedNonce = null) {
  try {
    if (expectedNonce) {
      const current = JSON.parse(storage.getItem(EMAIL_GUEST_LINK_KEY) || 'null')
      if (current?.nonce !== expectedNonce) return true
    }
    storage.removeItem(EMAIL_GUEST_LINK_KEY)
    return true
  } catch {
    return false
  }
}

/** Begin email identity linking for the existing anonymous user. */
export function createEmailGuestLinkAction(
  client,
  getOrigin = () => globalThis.window?.location?.origin,
  storage = null,
  createNonce = () => globalThis.crypto?.randomUUID?.(),
  { lockManager = globalThis.navigator?.locks, ttlMs = EMAIL_GUEST_LINK_TTL_MS } = {},
) {
  let pendingRequest = null
  return function linkEmailGuest(emailInput) {
    if (pendingRequest) return pendingRequest
    const email = typeof emailInput === 'string' ? emailInput.trim() : ''
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return Promise.resolve({ error: 'Enter a valid email address.' })
    }
    const auth = client?.auth
    if (typeof auth?.getSession !== 'function' || typeof auth?.updateUser !== 'function') {
      return Promise.resolve({ error: 'Email account linking is unavailable. Check the Supabase configuration and try again.' })
    }
    const request = (async () => {
      const pendingStorage = safeEmailLinkStorage(storage)
      if (!pendingStorage) return { error: 'This browser cannot safely continue email linking. Your guest session is unchanged.' }
      const locked = await withEmailGuestLock(lockManager, async () => {
        if (emailGuestLinkStartLocks.has(pendingStorage)) {
          return { error: 'An email linking attempt is already being started. Your guest session is unchanged.' }
        }
        emailGuestLinkStartLocks.add(pendingStorage)
        let attemptNonce = null
        try {
        let redirectTo
        try { redirectTo = getOrigin() } catch { redirectTo = null }
        if (typeof redirectTo !== 'string' || !redirectTo) {
          return { error: 'Email linking could not determine a safe return address.' }
        }
        let existingRaw
        try { existingRaw = pendingStorage.getItem(EMAIL_GUEST_LINK_KEY) } catch {
          return { error: 'Email linking cannot safely check for another pending attempt.' }
        }
        if (existingRaw) {
          let existing
          try { existing = JSON.parse(existingRaw) } catch { existing = null }
          if (validPendingRecord(existing, Date.now(), true, ttlMs)) {
            return { error: 'An email verification attempt is already pending. Finish or restart it before requesting another.' }
          }
          if (!removePendingEmailLink(pendingStorage, existing?.nonce)) {
            return { error: 'An expired email linking attempt could not be cleared safely.' }
          }
        }

        const { data, error } = await auth.getSession()
        const session = data?.session
        const userId = session?.user?.id
        if (error || !session || !isUuid(userId) || session.user?.is_anonymous !== true) {
          return { error: 'Email can only be linked while a valid guest session is active.' }
        }
        let nonce
        try { nonce = createNonce() } catch { nonce = null }
        if (!isUuid(nonce)) return { error: 'Email linking is unavailable in this browser. Your guest session is unchanged.' }
        const callbackUrl = new URL(redirectTo)
        callbackUrl.searchParams.set(EMAIL_GUEST_LINK_PARAM, nonce)
        const record = { userId, email, nonce, createdAt: Date.now(), status: 'pending' }
        try {
          attemptNonce = nonce
          pendingStorage.setItem(EMAIL_GUEST_LINK_KEY, JSON.stringify(record))
        } catch {
          attemptNonce = null
          return { error: 'Email linking cannot safely store its temporary callback state. Your guest session is unchanged.' }
        }
        const result = await auth.updateUser({ email }, { emailRedirectTo: callbackUrl.toString() })
        if (result?.error) {
          if (!removePendingEmailLink(pendingStorage, nonce)) {
            return { error: 'Email linking failed and its temporary callback state could not be cleared. Your guest session remains active.' }
          }
          attemptNonce = null
          return { error: emailLinkError(result.error) }
        }
        return { error: null, verificationSent: true, email }
      } catch (error) {
        if (attemptNonce && !removePendingEmailLink(pendingStorage, attemptNonce)) {
          return { error: 'Email linking failed and its temporary callback state could not be cleared. Your guest session remains active.' }
        }
          return { error: error?.code || error?.message ? emailLinkError(error) : EMAIL_GUEST_LINK_ERROR }
        } finally {
          emailGuestLinkStartLocks.delete(pendingStorage)
        }
      })
      return locked.acquired ? locked.value : { error: locked.error }
    })()
    pendingRequest = request.finally(() => { pendingRequest = null })
    return pendingRequest
  }
}

function parseEmailGuestLinkCallback(callbackUrl) {
  try {
    const url = new URL(callbackUrl)
    const hash = new URLSearchParams(url.hash.replace(/^#/, ''))
    const params = new URLSearchParams(url.search)
    const nonce = params.get(EMAIL_GUEST_LINK_PARAM) || hash.get(EMAIL_GUEST_LINK_PARAM)
    const errorCode = params.get('error_code') || params.get('error') || hash.get('error_code') || hash.get('error')
    const description = params.get('error_description') || hash.get('error_description') || ''
    const hasResponse = params.has('code') || hash.has('code') || Boolean(errorCode || description)
    return { nonce, hasResponse, error: errorCode || description ? { code: errorCode || '', message: description || errorCode || '' } : null }
  } catch {
    return { nonce: null, hasResponse: false, error: null }
  }
}

async function verifyEmailGuestLink(client, record, authState, now) {
  if (!authState || authState.isLoading) return { waiting: true }
  if (!authState.session || !authState.isAuthenticated) return { error: EMAIL_GUEST_LINK_ERROR, conclusive: false }
  const auth = client?.auth
  if (typeof auth?.getSession !== 'function' || typeof auth?.getUser !== 'function') {
    return { error: 'Supabase could not verify the email link safely. Your guest session remains unchanged.', conclusive: false }
  }
  try {
    const sessionResult = await auth.getSession()
    const session = sessionResult?.data?.session
    if (sessionResult?.error || !session || session.user?.id !== record.userId) {
      return { error: 'Email verification did not preserve your guest identity. No account data was merged.', conclusive: true }
    }
    const userResult = await auth.getUser()
    const user = userResult?.data?.user
    if (userResult?.error || !user || !isUuid(user.id)) {
      return { error: 'Supabase could not verify the linked email. Your guest session remains unchanged.', conclusive: false }
    }
    const latest = await auth.getSession()
    if (latest?.error || latest?.data?.session?.user?.id !== record.userId || user.id !== record.userId) {
      return { error: 'Email verification did not preserve your guest identity. No account data was merged.', conclusive: true }
    }
    if (!user.email_confirmed_at || user.is_anonymous !== false) {
      return { waitingVerification: true, email: record.email }
    }
    if (typeof user.email !== 'string' || user.email.trim().toLowerCase() !== record.email.toLowerCase()) {
      return { error: 'The verified email does not match the requested address. Your guest session remains unchanged.', conclusive: true }
    }
    return { verified: true, userId: user.id, email: user.email.trim(), verifiedAt: now }
  } catch {
    return { error: 'Supabase could not verify the linked email. Your guest session remains unchanged.', conclusive: false }
  }
}

function readEmailLinkRecord(storage) {
  const raw = storage.getItem(EMAIL_GUEST_LINK_KEY)
  if (!raw) return { raw, record: null }
  try { return { raw, record: JSON.parse(raw) } } catch { return { raw, record: null, malformed: true } }
}

function writeEmailLinkRecordForNonce(storage, expectedNonce, record) {
  try {
    const current = readEmailLinkRecord(storage).record
    if (!current || current.nonce !== expectedNonce) return false
    storage.setItem(EMAIL_GUEST_LINK_KEY, JSON.stringify(record))
    return true
  } catch {
    return false
  }
}

function removeMalformedEmailRecord(storage) {
  try { storage.removeItem(EMAIL_GUEST_LINK_KEY); return true } catch { return false }
}

/** Process only an email callback carrying this flow's nonce. */
export function processEmailGuestLinkCallback({
  client,
  authState,
  callbackUrl = typeof window === 'undefined' ? '' : window.location.href,
  storage = null,
  now = Date.now(),
  lockManager = globalThis.navigator?.locks,
  ttlMs = EMAIL_GUEST_LINK_TTL_MS,
}) {
  const callback = parseEmailGuestLinkCallback(callbackUrl)
  if (!callback.nonce || !callback.hasResponse) return Promise.resolve({ pending: false })
  const existing = emailGuestCallbackPromises.get(callback.nonce)
  if (existing) return existing
  const pendingStorage = safeEmailLinkStorage(storage)
  if (!pendingStorage) return Promise.resolve({ pending: true, error: 'Email callback storage is unavailable. Your guest session was not changed.' })
  const operation = (async () => {
    const locked = await withEmailGuestLock(lockManager, async () => {
    let record
    try {
      const { raw, record: storedRecord, malformed } = readEmailLinkRecord(pendingStorage)
      if (!raw) return { pending: true, error: 'The email verification attempt could not be matched to this callback. Your guest session remains unchanged.' }
      record = storedRecord
      if (malformed) {
        if (!removeMalformedEmailRecord(pendingStorage)) return { pending: true, error: 'Malformed email verification state could not be cleared safely.' }
        return { pending: true, error: 'Email verification state was invalid. Your guest session remains unchanged.' }
      }
    } catch {
      return { pending: true, error: 'Email verification state could not be read safely.' }
    }
    if (!record || record.nonce !== callback.nonce) {
      return { pending: true, error: 'This email callback does not match a valid pending guest conversion.' }
    }
    if (record.status === 'email_verified') {
      return { pending: true, replay: true, error: 'This email callback has already been consumed. Rechecking the saved verified state.' }
    }
    if (record.status !== 'pending' || !validPendingRecord(record, now, true, ttlMs)) {
      if (!removePendingEmailLink(pendingStorage, callback.nonce)) return { pending: true, error: 'Expired or consumed email state could not be cleared safely.' }
      return { pending: true, error: 'This email verification link has expired or was already used. Your guest session remains unchanged.' }
    }
    const result = callback.error
      ? { error: /expired|invalid|token/.test(`${callback.error.code} ${callback.error.message}`.toLowerCase())
          ? 'This email verification link has expired or is invalid. Your guest session remains unchanged.'
          : 'Email verification could not be completed. Your guest session remains unchanged.', conclusive: true }
      : await verifyEmailGuestLink(client, record, authState, now)
    if (result.waiting) return { pending: true, waiting: true }
    if (result.verified) {
      const verifiedRecord = { ...record, status: 'email_verified', verifiedAt: result.verifiedAt }
      if (!writeEmailLinkRecordForNonce(pendingStorage, callback.nonce, verifiedRecord)) {
        return { pending: true, error: 'Email was verified, but its temporary state could not be saved safely.' }
      }
      return { pending: true, verified: true, userId: result.userId, email: result.email, nonce: record.nonce }
    }
    if (result.waitingVerification) return { pending: true, waitingVerification: true, email: result.email }
    if (!result.conclusive) return { pending: true, retryable: true, error: result.error || EMAIL_GUEST_LINK_ERROR }
    if (!removePendingEmailLink(pendingStorage, callback.nonce)) {
      return { pending: true, error: 'Email verification failed and temporary state could not be cleared safely.' }
    }
    return { pending: true, error: result.error || EMAIL_GUEST_LINK_ERROR }
    })
    return locked.acquired ? locked.value : { pending: true, retryable: true, error: locked.error }
  })()
  emailGuestCallbackPromises.set(callback.nonce, operation)
  const clear = () => { if (emailGuestCallbackPromises.get(callback.nonce) === operation) emailGuestCallbackPromises.delete(callback.nonce) }
  operation.then(clear, clear)
  return operation
}

/** Restore a stored email-conversion stage only after fresh Supabase verification. */
export async function restoreVerifiedEmailGuestConversion({
  client,
  authState,
  storage = null,
  now = Date.now(),
  lockManager = globalThis.navigator?.locks,
  ttlMs = EMAIL_GUEST_LINK_TTL_MS,
}) {
  const pendingStorage = safeEmailLinkStorage(storage)
  if (!pendingStorage) return { pending: false }
  const locked = await withEmailGuestLock(lockManager, async () => {
    let parsed
    try { parsed = readEmailLinkRecord(pendingStorage) } catch {
      return { error: 'Email conversion state could not be read safely. Password setup is locked.' }
    }
    const { raw, record, malformed } = parsed
    if (!raw) return { pending: false }
    if (malformed || !record || !isUuid(record.userId) || !isUuid(record.nonce)
      || typeof record.email !== 'string' || record.email.length <= 3
      || !Number.isFinite(record.createdAt)
      || !['pending', 'email_verified'].includes(record.status)) {
      return removeMalformedEmailRecord(pendingStorage)
        ? { pending: true, error: 'Invalid email conversion state was cleared. Password setup remains locked.' }
        : { pending: true, error: 'Invalid email conversion state could not be cleared safely.' }
    }
    const isVerified = record.status === 'email_verified'
    if (isVerified ? !validVerifiedRecord(record, now, ttlMs) : !validPendingRecord(record, now, true, ttlMs)) {
      return removePendingEmailLink(pendingStorage, record.nonce)
        ? { pending: true, error: 'Email conversion state expired. Start verification again to continue.' }
        : { pending: true, error: 'Expired email conversion state could not be cleared safely.' }
    }
    if (!authState || authState.isLoading) return { pending: true, waiting: true }
    if (!authState.session || !authState.isAuthenticated || authState.session.user?.id !== record.userId) {
      return { pending: true, waiting: true }
    }
    const check = await verifyEmailGuestLink(client, record, authState, now)
    if (check.verified) {
      const verifiedRecord = isVerified ? record : { ...record, status: 'email_verified', verifiedAt: now }
      if (!isVerified && !writeEmailLinkRecordForNonce(pendingStorage, record.nonce, verifiedRecord)) {
        return { pending: true, error: 'Verified email state could not be saved safely. Password setup is locked.' }
      }
      return { pending: true, verified: true, userId: check.userId, email: check.email, nonce: record.nonce }
    }
    if (check.waitingVerification) {
      if (isVerified && removePendingEmailLink(pendingStorage, record.nonce)) {
        return { pending: true, error: 'The verified email state is no longer valid. Password setup is locked.' }
      }
      return { pending: true, waitingVerification: true, email: record.email }
    }
    if (check.conclusive) {
      return removePendingEmailLink(pendingStorage, record.nonce)
        ? { pending: true, error: check.error || 'Email identity verification failed. Password setup is locked.' }
        : { pending: true, error: 'Invalid email state could not be cleared safely.' }
    }
    return { pending: true, retryable: true, error: check.error || 'Supabase verification is temporarily unavailable. Password setup remains locked.' }
  })
  return locked.acquired ? locked.value : { pending: true, retryable: true, error: locked.error }
}

/** Set a password only for an email conversion verified in this controller. */
export function createEmailGuestPasswordAction(
  client,
  { storage = null, lockManager = globalThis.navigator?.locks, ttlMs = EMAIL_GUEST_LINK_TTL_MS } = {},
) {
  let verifiedIdentity = null
  let pendingRequest = null
  return {
    setVerifiedIdentity(identity) { verifiedIdentity = identity },
    clearVerifiedIdentity() { verifiedIdentity = null },
    submit(password) {
      if (pendingRequest) return pendingRequest
      if (typeof password !== 'string' || password.length < 8) {
        return Promise.resolve({ error: 'Use a password with at least 8 characters.' })
      }
      if (!verifiedIdentity || typeof client?.auth?.updateUser !== 'function') {
        return Promise.resolve({ error: 'Verify your email before setting a password.' })
      }
      const expected = verifiedIdentity
      const request = (async () => {
        const pendingStorage = safeEmailLinkStorage(storage)
        if (!pendingStorage) return { error: 'Email conversion storage is unavailable. Password setup is locked.' }
        const locked = await withEmailGuestLock(lockManager, async () => {
        try {
          const stored = readEmailLinkRecord(pendingStorage).record
          if (!validVerifiedRecord(stored, Date.now(), ttlMs) || stored.nonce !== expected.nonce
            || stored.userId !== expected.userId || stored.email.toLowerCase() !== expected.email.toLowerCase()) {
            return { error: 'Verified email state is missing, expired, or no longer matches this session. Password setup is locked.' }
          }
          const { data: beforeData, error: beforeError } = await client.auth.getSession()
          const before = beforeData?.session
          if (beforeError || before?.user?.id !== expected.userId) return { error: 'Your verified guest session is no longer active. No account data was changed.' }
          const { data: verifiedData, error: verifyError } = await client.auth.getUser()
          const user = verifiedData?.user
          if (verifyError || user?.id !== expected.userId || user?.email?.toLowerCase() !== expected.email.toLowerCase()
            || !user.email_confirmed_at || user.is_anonymous !== false) {
            return { error: 'Supabase could not confirm the verified guest identity. No password was changed.' }
          }
          const { error } = await client.auth.updateUser({ password })
          if (error) return { error: safePasswordUpdateError(error) }
          const [{ data: afterData, error: afterSessionError }, { data: afterUserData, error: afterUserError }] = await Promise.all([
            client.auth.getSession(), client.auth.getUser(),
          ])
          const afterSession = afterData?.session
          const afterUser = afterUserData?.user
          if (afterSessionError || afterUserError || afterSession?.user?.id !== expected.userId
            || afterUser?.id !== expected.userId || afterUser?.email?.toLowerCase() !== expected.email.toLowerCase()
            || !afterUser.email_confirmed_at || afterUser.is_anonymous !== false) {
            return { error: 'The password was updated, but NEXUS could not verify the same account afterward. Please refresh and check your account.' }
          }
          if (!removePendingEmailLink(pendingStorage, expected.nonce)) {
            return { error: 'The password was updated, but temporary verification state could not be cleared safely. Please refresh and verify the account.' }
          }
          verifiedIdentity = null
          return { error: null, success: true, userId: afterUser.id }
        } catch {
          return { error: 'Password setup could not be completed. Your session remains active.' }
        }
        })
        return locked.acquired ? locked.value : { error: locked.error }
      })()
      pendingRequest = request.finally(() => { pendingRequest = null })
      return pendingRequest
    },
  }
}

function safePasswordUpdateError(error) {
  const code = typeof error?.code === 'string' ? error.code.toLowerCase() : ''
  const message = typeof error?.message === 'string' ? error.message.toLowerCase() : ''
  if (/weak_password|password.*(short|weak)/.test(`${code} ${message}`)) return 'Choose a stronger password and try again.'
  if (/reauthentication|reauthenticate/.test(`${code} ${message}`)) return 'Your session needs to be refreshed. Please try again.'
  return 'Password setup could not be completed. Please try again.'
}

function isUuid(value) {
  return typeof value === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
}

function safeGuestLinkStorage(storage) {
  try {
    return storage ?? globalThis.window?.sessionStorage ?? null
  } catch {
    return null
  }
}

function safeEmailLinkStorage(storage) {
  try {
    // Verification links commonly open a new tab; localStorage is shared by
    // same-origin tabs, while the PKCE verifier and live session remain SDK-owned.
    return storage ?? globalThis.window?.localStorage ?? null
  } catch {
    return null
  }
}

/**
 * Start a Google identity link for the currently authenticated anonymous user.
 * The original UUID is kept only in sessionStorage so it survives the PKCE
 * redirect, then consumed by processGoogleGuestLinkCallback().
 */
export function createGoogleGuestLinkAction(
  client,
  getOrigin = () => globalThis.window?.location?.origin,
  storage = null,
  createNonce = () => globalThis.crypto?.randomUUID?.(),
) {
  let pendingRequest = null

  return function linkGoogleGuest() {
    if (pendingRequest) return pendingRequest

    const auth = client?.auth
    if (typeof auth?.getSession !== 'function' || typeof auth?.linkIdentity !== 'function') {
      return Promise.resolve({ error: 'Google account linking is unavailable. Check the Supabase configuration and try again.' })
    }

    const request = (async () => {
      const sessionStorage = safeGuestLinkStorage(storage)
      if (!sessionStorage) {
        return { error: 'This browser cannot safely continue Google account linking. Your guest session is unchanged.' }
      }
      if (googleGuestLinkStartLocks.has(sessionStorage)) {
        return { error: 'A Google linking attempt is already being started. Your guest session is unchanged.' }
      }
      googleGuestLinkStartLocks.add(sessionStorage)

      let redirectTo
      try {
        redirectTo = getOrigin()
      } catch {
        redirectTo = null
      }
      if (typeof redirectTo !== 'string' || !redirectTo) {
        googleGuestLinkStartLocks.delete(sessionStorage)
        return { error: 'Google account linking could not determine a safe return address.' }
      }

      let attemptNonce = null
      try {
        const now = Date.now()
        let existingRaw
        try {
          existingRaw = sessionStorage.getItem(GOOGLE_GUEST_LINK_KEY)
        } catch {
          return { error: 'Google account linking cannot safely check for another pending attempt.' }
        }
        if (existingRaw) {
          let existingRecord
          try { existingRecord = JSON.parse(existingRaw) } catch { existingRecord = null }
          const existingIsActive = isUuid(existingRecord?.userId)
            && isUuid(existingRecord?.nonce)
            && Number.isFinite(existingRecord?.createdAt)
            && now - existingRecord.createdAt <= GOOGLE_GUEST_LINK_TTL_MS
            && existingRecord.createdAt <= now + 60_000
          if (existingIsActive) {
            return { error: 'A Google linking attempt is already pending. Finish or cancel it before starting another.' }
          }
          try {
            sessionStorage.removeItem(GOOGLE_GUEST_LINK_KEY)
          } catch {
            return { error: 'An expired Google linking attempt could not be cleared safely.' }
          }
        }

        const { data, error } = await auth.getSession()
        const session = data?.session
        const userId = session?.user?.id
        if (error || !session || !isUuid(userId) || session.user?.is_anonymous !== true) {
          return { error: 'Google can only be linked while a valid guest session is active.' }
        }

        let nonce
        try { nonce = createNonce() } catch { nonce = null }
        if (!isUuid(nonce)) {
          return { error: 'Google account linking is unavailable in this browser. Your guest session is unchanged.' }
        }
        const callbackUrl = new URL(redirectTo)
        callbackUrl.searchParams.set(GOOGLE_GUEST_LINK_PARAM, nonce)
        try {
          attemptNonce = nonce
          sessionStorage.setItem(GOOGLE_GUEST_LINK_KEY, JSON.stringify({ userId, nonce, createdAt: Date.now() }))
        } catch {
          attemptNonce = null
          return { error: 'Google account linking cannot safely store its temporary callback state. Your guest session is unchanged.' }
        }

        const result = await auth.linkIdentity({
          provider: 'google',
          options: { redirectTo: callbackUrl.toString() },
        })
        if (result?.error) {
          if (!removePendingLinkState(sessionStorage, nonce)) {
            return { error: 'Google linking failed and its temporary callback state could not be cleared. Your guest session remains active.' }
          }
          attemptNonce = null
          return { error: safeGuestLinkError(result.error) }
        }

        const url = result?.data?.url
        if (typeof url !== 'string' || !isSafeOAuthRedirect(url)) {
          if (!removePendingLinkState(sessionStorage, nonce)) {
            return { error: 'Google linking could not start and its temporary callback state could not be cleared.' }
          }
          attemptNonce = null
          return { error: GOOGLE_GUEST_LINK_ERROR }
        }

        // auth-js v2.119.0 performs the browser redirect itself unless
        // skipBrowserRedirect is set. Do not assign the same URL again here.
        return { error: null, redirecting: true }
      } catch (error) {
        if (attemptNonce && !removePendingLinkState(sessionStorage, attemptNonce)) {
          return { error: 'Google linking failed and its temporary callback state could not be cleared. Your guest session remains active.' }
        }
        return { error: error?.code || error?.message ? safeGuestLinkError(error) : GOOGLE_GUEST_LINK_ERROR }
      } finally {
        googleGuestLinkStartLocks.delete(sessionStorage)
      }
    })()

    pendingRequest = request.finally(() => { pendingRequest = null })
    return pendingRequest
  }
}

function safeGuestLinkError(error) {
  const code = typeof error?.code === 'string' ? error.code.toLowerCase() : ''
  const message = typeof error === 'string'
    ? error.toLowerCase()
    : typeof error?.message === 'string' ? error.message.toLowerCase() : ''
  if (
    code.includes('access_denied') || code.includes('cancel')
    || message.includes('access_denied') || message.includes('access denied')
    || message.includes('cancelled') || message.includes('canceled') || message.includes('user denied')
  ) {
    return 'Google linking was cancelled. Your guest session is unchanged.'
  }
  if (
    code.includes('identity_already_exists') || code.includes('identity_not_found')
    || message.includes('already exists') || message.includes('already linked')
  ) {
    return 'That Google account is already connected to another account. Sign in to that account separately; your guest data was not merged.'
  }
  return GOOGLE_GUEST_LINK_ERROR
}

function isSafeOAuthRedirect(value) {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname))
  } catch {
    return false
  }
}

function parseGuestLinkCallback(callbackUrl) {
  try {
    const url = new URL(callbackUrl)
    const hash = new URLSearchParams(url.hash.replace(/^#/, ''))
    const nonce = url.searchParams.get(GOOGLE_GUEST_LINK_PARAM) || hash.get(GOOGLE_GUEST_LINK_PARAM)
    const params = new URLSearchParams(url.search)
    const error = params.get('error_code') || params.get('error') || hash.get('error_code') || hash.get('error')
    const description = params.get('error_description') || hash.get('error_description') || ''
    const hasCode = params.has('code') || hash.has('code')
    return { nonce, hasResponse: hasCode || Boolean(error || description), error: error || description ? { code: error || '', message: description || error || '' } : null }
  } catch {
    return { nonce: null, hasResponse: false, error: null }
  }
}

function removePendingLinkState(storage, expectedNonce = null) {
  try {
    if (expectedNonce) {
      const current = JSON.parse(storage.getItem(GOOGLE_GUEST_LINK_KEY) || 'null')
      if (current?.nonce !== expectedNonce) return true
    }
    storage.removeItem(GOOGLE_GUEST_LINK_KEY)
    return true
  } catch {
    return false
  }
}

export function cancelPendingGoogleGuestLink(storage = null) {
  const sessionStorage = safeGuestLinkStorage(storage)
  if (!sessionStorage) return { error: 'The pending Google link could not be checked safely.' }
  try {
    if (!sessionStorage.getItem(GOOGLE_GUEST_LINK_KEY)) return { cancelled: false, error: null }
  } catch {
    return { error: 'The pending Google link could not be read safely.' }
  }
  if (!removePendingLinkState(sessionStorage)) {
    return { error: 'The pending Google link could not be cleared safely.' }
  }
  return { cancelled: true, error: null }
}

async function verifyGuestLinkCallback(client, record, callback, authState, now) {
  if (callback.error) return { success: false, error: safeGuestLinkError(callback.error) }
  if (!authState || authState.isLoading) return { waiting: true }
  if (!authState.session || !authState.isAuthenticated) {
    return { success: false, error: GOOGLE_GUEST_LINK_ERROR }
  }

  const auth = client?.auth
  if (typeof auth?.getSession !== 'function' || typeof auth?.getUser !== 'function') {
    return { success: false, error: 'Google linking could not verify your restored session with Supabase.' }
  }

  try {
    const firstSessionResult = await auth.getSession()
    const firstSession = firstSessionResult?.data?.session
    if (firstSessionResult?.error || !firstSession || firstSession.user?.id !== record.userId) {
      return { success: false, error: 'Google linking did not preserve your guest identity. No account data was merged.' }
    }

    const userResult = await auth.getUser()
    const verifiedUser = userResult?.data?.user
    if (userResult?.error || !verifiedUser || !isUuid(verifiedUser.id)) {
      return { success: false, error: 'Supabase could not verify the linked account. Your guest session remains unchanged.' }
    }

    const latestSessionResult = await auth.getSession()
    const latestSession = latestSessionResult?.data?.session
    if (latestSessionResult?.error || !latestSession || latestSession.user?.id !== record.userId) {
      return { success: false, error: 'Google linking did not preserve your guest identity. No account data was merged.' }
    }
    if (verifiedUser.id !== record.userId) {
      return { success: false, error: 'Google linking did not preserve your guest identity. No account data was merged.' }
    }
    if (verifiedUser.is_anonymous !== false) {
      return { success: false, error: 'Supabase has not confirmed this account as permanent yet. Your guest session remains available.' }
    }
    if (!Number.isFinite(record.createdAt) || now - record.createdAt > GOOGLE_GUEST_LINK_TTL_MS || record.createdAt > now + 60_000) {
      return { success: false, error: 'This Google linking callback has expired. Your guest session remains unchanged.' }
    }
    return { success: true, error: null }
  } catch {
    return { success: false, error: 'Supabase could not verify the linked account. Your guest session remains unchanged.' }
  }
}

/** Process only the callback carrying the nonce placed in this link operation's redirect URL. */
export function processGoogleGuestLinkCallback({
  client,
  authState,
  callbackUrl = typeof window === 'undefined' ? '' : window.location.href,
  storage = null,
  now = Date.now(),
}) {
  const callback = parseGuestLinkCallback(callbackUrl)
  if (!callback.nonce || !callback.hasResponse) return Promise.resolve({ pending: false })

  const existing = googleGuestCallbackPromises.get(callback.nonce)
  if (existing) return existing

  const sessionStorage = safeGuestLinkStorage(storage)
  if (!sessionStorage) {
    return Promise.resolve({ pending: true, success: false, error: 'Google linking callback storage is unavailable. Your guest session was not changed.' })
  }

  const operation = (async () => {
    let record
    let raw
    try {
      raw = sessionStorage.getItem(GOOGLE_GUEST_LINK_KEY)
    } catch {
      return { pending: true, success: false, error: 'Google linking callback state could not be read safely.' }
    }
    if (!raw) return { pending: true, success: false, error: 'The Google linking attempt could not be matched to this callback. Your guest session remains unchanged.' }
    try {
      record = JSON.parse(raw)
    } catch {
      if (!removePendingLinkState(sessionStorage)) {
        return { pending: true, success: false, error: 'Invalid Google linking state could not be cleared safely.' }
      }
      return { pending: true, success: false, error: 'Google linking state was invalid. Your guest session remains unchanged.' }
    }

    // A normal login/signup callback has no link nonce and never reaches this
    // branch. A callback with a different nonce is rejected without consuming
    // the state for another outstanding link operation.
    if (!record || record.nonce !== callback.nonce) {
      return { pending: true, success: false, error: 'This Google callback does not match the pending guest-link attempt.' }
    }
    if (!isUuid(record.userId) || !Number.isFinite(record.createdAt)) {
      if (!removePendingLinkState(sessionStorage)) {
        return { pending: true, success: false, error: 'Invalid Google linking state could not be cleared safely.' }
      }
      return { pending: true, success: false, error: 'Google linking state was invalid. Your guest session remains unchanged.' }
    }

    const outcome = await verifyGuestLinkCallback(client, record, callback, authState, now)
    if (outcome.waiting) return { pending: true, waiting: true }
    if (!removePendingLinkState(sessionStorage)) {
      return { pending: true, success: false, error: 'Google linking was checked but its temporary callback state could not be cleared safely.' }
    }
    return { pending: true, success: outcome.success === true, error: outcome.error || null }
  })()

  googleGuestCallbackPromises.set(callback.nonce, operation)
  const removeInFlight = () => {
    if (googleGuestCallbackPromises.get(callback.nonce) === operation) {
      googleGuestCallbackPromises.delete(callback.nonce)
    }
  }
  operation.then(removeInFlight, removeInFlight)
  return operation
}

export function createGoogleOAuthAction(client, getOrigin = () => globalThis.window?.location?.origin) {
  let pendingRequest = null

  return function startGoogleOAuth() {
    if (pendingRequest) return pendingRequest
    if (typeof client?.auth?.signInWithOAuth !== 'function') {
      return Promise.resolve({ error: 'Google sign-in is unavailable. Check the Supabase configuration and try again.' })
    }

    let redirectTo
    try {
      redirectTo = getOrigin()
    } catch {
      redirectTo = null
    }
    if (typeof redirectTo !== 'string' || !redirectTo) {
      return Promise.resolve({ error: 'Google sign-in could not determine a safe return address.' })
    }

    const request = (async () => {
      try {
        const { error } = await client.auth.signInWithOAuth({
          provider: 'google',
          options: { redirectTo },
        })
        return error ? { error: safeOAuthError(error) } : { error: null }
      } catch (error) {
        return { error: safeOAuthError(error) }
      }
    })()

    pendingRequest = request.finally(() => { pendingRequest = null })
    return pendingRequest
  }
}

export function googleOAuthCallbackError(search = '', hash = '') {
  const query = new URLSearchParams(search)
  const fragment = new URLSearchParams(hash.replace(/^#/, ''))
  const code = query.get('error_code') || query.get('error') || fragment.get('error_code') || fragment.get('error')
  const description = query.get('error_description') || fragment.get('error_description') || ''
  if (!code && !description) return null
  return safeOAuthError({ code: code || '', message: description })
}

export function shouldConfirmGuestAccountSwitch(isAnonymous) {
  return isAnonymous === true
}

export function requestGoogleOAuth({ isAnonymous, confirmed = false, start }) {
  if (shouldConfirmGuestAccountSwitch(isAnonymous) && !confirmed) return { requiresConfirmation: true }
  return start()
}

/** Submit through the already-configured client; the context owns auth state. */
export function createAuthFormActions(client) {
  let pendingRequest = null

  return {
    submit(mode, values) {
      const validation = validateAuthForm(mode, values)
      if (!validation.valid) return Promise.resolve({ error: validation.error })
      if (pendingRequest) return pendingRequest

      const action = mode === 'login'
        ? client?.auth?.signInWithPassword
        : client?.auth?.signUp
      if (typeof action !== 'function') {
        return Promise.resolve({ error: 'Authentication is unavailable. Check the Supabase configuration and try again.' })
      }

      const request = (async () => {
        try {
          const result = mode === 'login'
            ? await client.auth.signInWithPassword(validation.value)
            : await client.auth.signUp(validation.value)
          if (result?.error) return { error: safeAuthError(result.error, mode) }

          const data = result?.data
          if (mode === 'login') {
            if (!data?.session || !data?.user) {
              return { error: 'We could not confirm the sign-in. Please try again.' }
            }
            return { error: null, session: data.session, user: data.user, requiresEmailConfirmation: false }
          }

          if (!data?.user) return { error: 'We could not confirm account creation. Please try again.' }
          return {
            error: null,
            session: data.session ?? null,
            user: data.user,
            requiresEmailConfirmation: !data.session,
          }
        } catch (error) {
          return { error: safeAuthError(error, mode) }
        }
      })()

      pendingRequest = request.finally(() => { pendingRequest = null })
      return pendingRequest
    },
  }
}

export async function continueToWorkspace({ isAuthenticated, signInAsGuest, onNavigate }) {
  if (isAuthenticated) {
    onNavigate('Dashboard')
    return { error: null, alreadyAuthenticated: true }
  }
  const result = await signInAsGuest()
  if (!result?.error && result?.session) onNavigate('Dashboard')
  return result
}
