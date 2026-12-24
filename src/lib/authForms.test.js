import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createClient } from '@supabase/supabase-js'
import { createAuthStateController } from '../context/AuthContext.js'
import { cancelPendingGoogleGuestLink, continueToWorkspace, createAuthFormActions, createEmailGuestLinkAction, createEmailGuestPasswordAction, createGoogleGuestLinkAction, createGoogleOAuthAction, createPasswordResetAction, getAccountIdentityInfo, googleOAuthCallbackError, processEmailGuestLinkCallback, processGoogleGuestLinkCallback, requestGoogleOAuth, resolveEmailGuestLinkTtlMs, restoreVerifiedEmailGuestConversion, validateAuthForm } from './authForms.js'

function createMemoryStorage() {
  const values = new Map()
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key),
    values,
  }
}

function createMockWebLocks() {
  let tail = Promise.resolve()
  return {
    async request(_name, _options, callback) {
      const previous = tail
      let release
      tail = new Promise((resolve) => { release = resolve })
      await previous
      try { return await callback({ name: 'mock-lock' }) } finally { release() }
    },
  }
}

const emailTestLocks = createMockWebLocks()

test('account identity details use only verified Supabase user metadata', () => {
  assert.equal(getAccountIdentityInfo({ id: 'guest' }, true).label, 'Guest session')
  assert.equal(getAccountIdentityInfo({ app_metadata: { provider: 'google', providers: ['google'] } }).label, 'Google account')
  assert.equal(getAccountIdentityInfo({ identities: [{ provider: 'email' }] }).label, 'Email/password account')
  assert.equal(getAccountIdentityInfo({ app_metadata: { provider: 'email' }, identities: [{ provider: 'google' }] }).label, 'Google and email/password')
  assert.equal(getAccountIdentityInfo({ id: 'unknown' }).label, 'Account type unavailable')
})

test('password reset uses the configured application redirect and returns non-enumerating feedback', async () => {
  let request
  const action = createPasswordResetAction({ auth: {
    resetPasswordForEmail: async (...args) => { request = args; return { error: null } },
  } }, () => 'https://nexus.example')
  const result = await action('person@example.com')
  assert.deepEqual(request, ['person@example.com', { redirectTo: 'https://nexus.example' }])
  assert.deepEqual(result, {
    success: true,
    message: 'If this account can reset a password, instructions will be sent to its email address.',
  })
})

test('password reset safely handles provider failures, rate limits and missing configuration', async () => {
  const action = createPasswordResetAction({ auth: {
    resetPasswordForEmail: async () => ({ error: { message: 'sensitive account lookup detail' } }),
  } }, () => 'https://nexus.example')
  const failed = await action('person@example.com')
  assert.equal(failed.error, 'Password reset could not be requested. Please try again.')
  assert.doesNotMatch(failed.error, /sensitive account lookup/)

  const limited = createPasswordResetAction({ auth: {
    resetPasswordForEmail: async () => ({ error: { code: 'over_email_send_rate_limit' } }),
  } }, () => 'https://nexus.example')
  assert.match((await limited('person@example.com')).error, /Too many password reset requests/)
  assert.match((await createPasswordResetAction({ auth: {} })('person@example.com')).error, /unavailable/)
})

test('login validation rejects empty fields and invalid email', () => {
  assert.equal(validateAuthForm('login', {}).error, 'Enter your email address.')
  assert.equal(validateAuthForm('login', { email: 'bad-email', password: 'secret' }).error, 'Enter a valid email address.')
  assert.equal(validateAuthForm('login', { email: 'person@example.com', password: '' }).error, 'Enter your password.')
})

test('signup validation checks email, password length and confirmation', () => {
  assert.equal(validateAuthForm('signup', {
    email: 'person@example.com', password: 'short', confirmPassword: 'short',
  }).error, 'Use a password with at least 8 characters.')
  assert.equal(validateAuthForm('signup', {
    email: 'person@example.com', password: 'long-enough', confirmPassword: 'different',
  }).error, 'The passwords do not match.')
  assert.deepEqual(validateAuthForm('signup', {
    email: ' person@example.com ', password: 'long-enough', confirmPassword: 'long-enough',
  }), { valid: true, value: { email: 'person@example.com', password: 'long-enough' } })
})

test('login succeeds with a session and preserves subscription-driven auth state updates', async () => {
  let listener
  const session = { access_token: 'mock-token', user: { id: 'account-1', email: 'person@example.com', is_anonymous: false } }
  const client = { auth: {
    getSession: async () => ({ data: { session: null }, error: null }),
    onAuthStateChange: (callback) => {
      listener = callback
      return { data: { subscription: { unsubscribe() {} } } }
    },
    signInWithPassword: async (credentials) => {
      assert.deepEqual(credentials, { email: 'person@example.com', password: 'password123' })
      listener('SIGNED_IN', session)
      return { data: { user: session.user, session }, error: null }
    },
  } }
  const controller = createAuthStateController(client)
  controller.start()
  await new Promise((resolve) => setImmediate(resolve))
  const actions = createAuthFormActions(client)

  const result = await actions.submit('login', {
    email: 'person@example.com', password: 'password123',
  })

  assert.equal(result.error, null)
  assert.equal(result.session, session)
  assert.equal(controller.getSnapshot().userId, 'account-1')
  assert.equal(controller.getSnapshot().isAnonymous, false)
  controller.stop()
})

test('login failures return safe messages without provider details', async () => {
  const client = { auth: { signInWithPassword: async () => ({
    data: null,
    error: { code: 'invalid_login_credentials', message: 'private provider detail and token' },
  }) } }
  const result = await createAuthFormActions(client).submit('login', {
    email: 'person@example.com', password: 'password123',
  })

  assert.match(result.error, /Email or password is incorrect.*Continue with Google/)
  assert.equal(result.error.includes('private provider detail'), false)
  assert.equal(result.error.includes('token'), false)
})

test('signup reports successful email-confirmation-required state', async () => {
  const client = { auth: { signUp: async () => ({
    data: { user: { id: 'new-account', email: 'person@example.com' }, session: null },
    error: null,
  }) } }
  const result = await createAuthFormActions(client).submit('signup', {
    email: 'person@example.com', password: 'password123', confirmPassword: 'password123',
  })

  assert.equal(result.error, null)
  assert.equal(result.requiresEmailConfirmation, true)
  assert.equal(result.session, null)
})

test('signup success with an immediate session does not request confirmation', async () => {
  const session = { user: { id: 'new-account', is_anonymous: false } }
  const client = { auth: { signUp: async () => ({
    data: { user: session.user, session },
    error: null,
  }) } }
  const result = await createAuthFormActions(client).submit('signup', {
    email: 'person@example.com', password: 'password123', confirmPassword: 'password123',
  })

  assert.equal(result.error, null)
  assert.equal(result.requiresEmailConfirmation, false)
  assert.equal(result.session, session)
})

test('signup failure maps duplicate email and never exposes raw provider errors', async () => {
  const client = { auth: { signUp: async () => ({
    data: null,
    error: { code: 'user_already_exists', message: 'raw response with secret value' },
  }) } }
  const result = await createAuthFormActions(client).submit('signup', {
    email: 'person@example.com', password: 'password123', confirmPassword: 'password123',
  })

  assert.equal(result.error, 'An account with this email already exists. Try signing in instead.')
  assert.equal(result.error.includes('secret value'), false)
})

test('invalid forms do not call Supabase', async () => {
  let callCount = 0
  const client = { auth: { signInWithPassword: async () => { callCount += 1 } } }
  const result = await createAuthFormActions(client).submit('login', { email: '', password: '' })

  assert.equal(result.error, 'Enter your email address.')
  assert.equal(callCount, 0)
})

test('concurrent form submissions share one Supabase request', async () => {
  let resolveLogin
  let callCount = 0
  const session = { user: { id: 'account-1' } }
  const client = { auth: { signInWithPassword: () => {
    callCount += 1
    return new Promise((resolve) => { resolveLogin = () => resolve({ data: { session, user: session.user }, error: null }) })
  } } }
  const actions = createAuthFormActions(client)
  const values = { email: 'person@example.com', password: 'password123' }
  const first = actions.submit('login', values)
  const second = actions.submit('login', values)

  assert.equal(callCount, 1)
  resolveLogin()
  assert.deepEqual(await first, await second)
})

test('guest continuation navigates only after session availability', async () => {
  const navigated = []
  const successful = await continueToWorkspace({
    isAuthenticated: false,
    signInAsGuest: async () => ({ session: { user: { id: 'guest' } }, error: null }),
    onNavigate: (page) => navigated.push(page),
  })
  assert.equal(successful.error, null)
  assert.deepEqual(navigated, ['Dashboard'])

  const failed = await continueToWorkspace({
    isAuthenticated: false,
    signInAsGuest: async () => ({ session: null, error: 'Guest access unavailable.' }),
    onNavigate: (page) => navigated.push(page),
  })
  assert.equal(failed.error, 'Guest access unavailable.')
  assert.deepEqual(navigated, ['Dashboard'])
})

test('an existing authenticated guest can return without a second sign-in', async () => {
  let signInCalls = 0
  const navigated = []
  await continueToWorkspace({
    isAuthenticated: true,
    signInAsGuest: async () => { signInCalls += 1 },
    onNavigate: (page) => navigated.push(page),
  })

  assert.equal(signInCalls, 0)
  assert.deepEqual(navigated, ['Dashboard'])
})

test('Google OAuth calls the existing client with provider and origin redirect', async () => {
  let options
  const client = { auth: { signInWithOAuth: async (request) => { options = request; return { error: null } } } }
  const result = await createGoogleOAuthAction(client, () => 'https://nexus.example')()

  assert.equal(result.error, null)
  assert.deepEqual(options, {
    provider: 'google',
    options: { redirectTo: 'https://nexus.example' },
  })
})

test('Google OAuth initiation errors are mapped without exposing provider details', async () => {
  const client = { auth: { signInWithOAuth: async () => ({
    error: { code: 'provider_error', message: 'secret provider response and client_secret' },
  }) } }
  const result = await createGoogleOAuthAction(client, () => 'https://nexus.example')()

  assert.equal(result.error, 'Google sign-in could not be completed. Please try again.')
  assert.equal(result.error.includes('secret'), false)
})

test('Google OAuth safely handles thrown errors and cancellation callback parameters', async () => {
  const action = createGoogleOAuthAction({ auth: { signInWithOAuth: async () => {
    throw new Error('sensitive provider diagnostic')
  } } }, () => 'https://nexus.example')
  assert.equal((await action()).error, 'Google sign-in could not be completed. Please try again.')
  assert.equal(
    googleOAuthCallbackError('?error=access_denied&error_description=private+provider+detail'),
    'Google sign-in was cancelled. Your current session is unchanged.',
  )
  assert.equal(
    googleOAuthCallbackError('', '#error=server_error&error_description=internal'),
    'Google sign-in could not be completed. Please try again.',
  )
  assert.equal(googleOAuthCallbackError('', ''), null)
})

test('concurrent Google OAuth initiation shares one provider request', async () => {
  let resolveOAuth
  let callCount = 0
  const action = createGoogleOAuthAction({ auth: { signInWithOAuth: () => {
    callCount += 1
    return new Promise((resolve) => { resolveOAuth = () => resolve({ error: null }) })
  } } }, () => 'https://nexus.example')

  const first = action()
  const second = action()
  assert.equal(callCount, 1)
  assert.equal(first, second)
  resolveOAuth()
  assert.deepEqual(await first, { error: null })
})

test('guest OAuth requires confirmation and cancellation starts no provider request', () => {
  let callCount = 0
  const start = () => { callCount += 1 }

  const request = requestGoogleOAuth({ isAnonymous: true, start })
  assert.deepEqual(request, { requiresConfirmation: true })
  // The cancel action leaves the confirmation state without invoking start.
  assert.equal(callCount, 0)
  requestGoogleOAuth({ isAnonymous: true, confirmed: true, start })
  assert.equal(callCount, 1)
})

test('Google guest conversion links the active anonymous identity and never starts sign-in', async () => {
  const storage = createMemoryStorage()
  const session = { user: { id: '11111111-1111-4111-8111-111111111111', is_anonymous: true } }
  let linkOptions
  let signInCalls = 0
  const client = { auth: {
    getSession: async () => ({ data: { session }, error: null }),
    linkIdentity: async (options) => {
      linkOptions = options
      return { data: { url: 'https://provider.example/authorize' }, error: null }
    },
    signInWithOAuth: async () => { signInCalls += 1 },
    signInWithPassword: async () => { signInCalls += 1 },
  } }
  const link = createGoogleGuestLinkAction(client, () => 'https://nexus.example', storage, () => 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')
  const result = await link()

  assert.deepEqual(linkOptions, { provider: 'google', options: { redirectTo: 'https://nexus.example/?nexus_google_link=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' } })
  assert.deepEqual(JSON.parse(storage.values.get('nexus:google-guest-link:pending')), {
    userId: '11111111-1111-4111-8111-111111111111', nonce: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', createdAt: JSON.parse(storage.values.get('nexus:google-guest-link:pending')).createdAt,
  })
  assert.equal(signInCalls, 0)
  assert.deepEqual(result, { error: null, redirecting: true })
})

test('installed auth-js performs the single browser redirect for linkIdentity', async () => {
  const previousWindow = globalThis.window
  const previousDocument = globalThis.document
  const assignedUrls = []
  const location = {
    origin: 'https://nexus.example',
    href: 'https://nexus.example/',
    assign: (url) => assignedUrls.push(url),
  }
  globalThis.window = { location }
  globalThis.document = {}

  const guestId = '31313131-3131-4131-8131-313131313131'
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const accessToken = `${encode({ alg: 'none', typ: 'JWT' })}.${encode({ sub: guestId, exp: Math.floor(Date.now() / 1000) + 3600 })}.${Buffer.from('signature').toString('base64url')}`
  const user = { id: guestId, aud: 'authenticated', role: 'authenticated', is_anonymous: true, app_metadata: {}, user_metadata: [] }
  const providerUrl = 'https://project.supabase.co/auth/v1/authorize?provider=google'
  const fetch = async (input) => {
    const url = new URL(String(input))
    if (url.pathname.endsWith('/user')) return Response.json(user)
    if (url.pathname.endsWith('/user/identities/authorize')) return Response.json({ url: providerUrl })
    return new Response('{}', { status: 404 })
  }

  try {
    const client = createClient('https://project.supabase.co', 'public-test-key', {
      auth: { flowType: 'pkce', persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: { fetch },
    })
    const { error: sessionError } = await client.auth.setSession({ access_token: accessToken, refresh_token: 'mock-refresh-token' })
    assert.equal(sessionError, null)

    const result = await createGoogleGuestLinkAction(
      client,
      () => 'https://nexus.example',
      createMemoryStorage(),
      () => '32323232-3232-4232-8232-323232323232',
    )()

    assert.equal(result.error, null)
    assert.equal(result.redirecting, true)
    assert.deepEqual(assignedUrls, [providerUrl])
  } finally {
    if (previousWindow === undefined) delete globalThis.window
    else globalThis.window = previousWindow
    if (previousDocument === undefined) delete globalThis.document
    else globalThis.document = previousDocument
  }
})

test('a second independent guest-link attempt preserves an existing pending record', async () => {
  const storage = createMemoryStorage()
  const existingRecord = {
    userId: '41414141-4141-4141-8141-414141414141',
    nonce: '42424242-4242-4242-8242-424242424242',
    createdAt: Date.now(),
  }
  const original = JSON.stringify(existingRecord)
  storage.setItem('nexus:google-guest-link:pending', original)
  let linkCalls = 0
  const result = await createGoogleGuestLinkAction({ auth: {
    getSession: async () => ({ data: { session: { user: { id: existingRecord.userId, is_anonymous: true } } }, error: null }),
    linkIdentity: async () => { linkCalls += 1; return { data: { url: 'https://provider.example/authorize' }, error: null } },
  } }, () => 'https://nexus.example', storage, () => '43434343-4343-4343-8343-434343434343')()

  assert.match(result.error, /already pending/)
  assert.equal(storage.values.get('nexus:google-guest-link:pending'), original)
  assert.equal(linkCalls, 0)
})

test('independent action instances cannot race and replace the pending UUID or nonce', async () => {
  const storage = createMemoryStorage()
  const guestId = '51515151-5151-4151-8151-515151515151'
  let finishLink
  let linkCalls = 0
  const client = { auth: {
    getSession: async () => ({ data: { session: { user: { id: guestId, is_anonymous: true } } }, error: null }),
    linkIdentity: () => {
      linkCalls += 1
      return new Promise((resolve) => { finishLink = () => resolve({ data: { url: 'https://provider.example/authorize' }, error: null }) })
    },
  } }
  const first = createGoogleGuestLinkAction(client, () => 'https://nexus.example', storage, () => '52525252-5252-4252-8252-525252525252')
  const second = createGoogleGuestLinkAction(client, () => 'https://nexus.example', storage, () => '53535353-5353-4353-8353-535353535353')
  const firstRequest = first()
  await new Promise((resolve) => setImmediate(resolve))
  const pendingRecord = storage.values.get('nexus:google-guest-link:pending')
  const secondResult = await second()
  assert.match(secondResult.error, /already being started/)
  assert.equal(storage.values.get('nexus:google-guest-link:pending'), pendingRecord)
  assert.equal(linkCalls, 1)
  finishLink()
  assert.equal((await firstRequest).error, null)
})

test('Google guest conversion rejects missing and permanent sessions before linking', async () => {
  for (const session of [null, { user: { id: '22222222-2222-4222-8222-222222222222', is_anonymous: false } }]) {
    let linkCalls = 0
    const link = createGoogleGuestLinkAction({ auth: {
      getSession: async () => ({ data: { session }, error: null }),
      linkIdentity: async () => { linkCalls += 1 },
    } }, () => 'https://nexus.example', createMemoryStorage(), () => 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb')
    const result = await link()
    assert.match(result.error, /valid guest session/)
    assert.equal(linkCalls, 0)
  }
})

test('Google guest conversion rejects missing, null, or malformed anonymous session claims', async () => {
  for (const claim of [undefined, null, 'true', 1]) {
    const storage = createMemoryStorage()
    let linkCalls = 0
    const session = { user: { id: '18181818-1818-4818-8818-181818181818', is_anonymous: claim } }
    const link = createGoogleGuestLinkAction({ auth: {
      getSession: async () => ({ data: { session }, error: null }),
      linkIdentity: async () => { linkCalls += 1 },
    } }, () => 'https://nexus.example', storage, () => '19191919-1919-4919-8919-191919191919')
    const result = await link()
    assert.match(result.error, /valid guest session/)
    assert.equal(linkCalls, 0)
    assert.equal(storage.values.size, 0)
  }
})

test('Google identity conflict during link initiation leaves the guest session in place', async () => {
  const storage = createMemoryStorage()
  const session = { user: { id: '20202020-2020-4020-8020-202020202020', is_anonymous: true } }
  const link = createGoogleGuestLinkAction({ auth: {
    getSession: async () => ({ data: { session }, error: null }),
    linkIdentity: async () => ({ data: null, error: { code: 'identity_already_exists', message: 'private conflict details' } }),
    signInWithOAuth: async () => { throw new Error('must not sign in') },
    signInWithPassword: async () => { throw new Error('must not sign in') },
  } }, () => 'https://nexus.example', storage, () => '21212121-2121-4121-8121-212121212121')
  const result = await link()
  assert.match(result.error, /already connected/)
  assert.equal(storage.values.size, 0)
  assert.equal(session.user.id, '20202020-2020-4020-8020-202020202020')
  assert.equal(session.user.is_anonymous, true)
  assert.equal(result.error.includes('private conflict details'), false)
})

test('app-level callback verifies restored session and user through Supabase getUser', async () => {
  const storage = createMemoryStorage()
  const guestId = '33333333-3333-4333-8333-333333333333'
  const nonce = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
  storage.setItem('nexus:google-guest-link:pending', JSON.stringify({ userId: guestId, nonce, createdAt: Date.now() }))
  let userLookups = 0
  const session = { user: { id: guestId, is_anonymous: true } }
  const client = { auth: {
    getSession: async () => ({ data: { session }, error: null }),
    getUser: async () => {
      userLookups += 1
      return { data: { user: { id: guestId, is_anonymous: false } }, error: null }
    },
  } }
  const callbackArgs = {
    client,
    authState: { session, isAuthenticated: true, isLoading: false },
    callbackUrl: `https://nexus.example/?code=pkce-code&nexus_google_link=${nonce}`,
    storage,
  }
  const result = await processGoogleGuestLinkCallback(callbackArgs)
  assert.equal(result.success, true)
  assert.equal(userLookups, 1)
  assert.equal(storage.values.size, 0)

  const replay = await processGoogleGuestLinkCallback(callbackArgs)
  assert.equal(replay.success, false)
  assert.match(replay.error, /could not be matched/)
  assert.equal(userLookups, 1)
})

test('callback rejects different UUIDs and missing, null, or nonboolean anonymous claims', async () => {
  const guestId = '44444444-4444-4444-8444-444444444444'
  const nonce = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
  for (const verifiedUser of [
    { id: '55555555-5555-4555-8555-555555555555', is_anonymous: false },
    { id: guestId },
    { id: guestId, is_anonymous: null },
    { id: guestId, is_anonymous: 'false' },
    { id: guestId, is_anonymous: true },
  ]) {
    const storage = createMemoryStorage()
    storage.setItem('nexus:google-guest-link:pending', JSON.stringify({ userId: guestId, nonce, createdAt: Date.now() }))
    const client = { auth: {
      getSession: async () => ({ data: { session: { user: { id: guestId } } }, error: null }),
      getUser: async () => ({ data: { user: verifiedUser }, error: null }),
    } }
    const result = await processGoogleGuestLinkCallback({
      client,
      authState: { session: { user: { id: guestId } }, isAuthenticated: true, isLoading: false },
      callbackUrl: `https://nexus.example/?code=pkce-code&nexus_google_link=${nonce}`,
      storage,
    })
    assert.equal(result.success, false)
    assert.ok(result.error)
  }
})

test('callback fails safely when Supabase getUser cannot verify the current user', async () => {
  const storage = createMemoryStorage()
  const guestId = '22222222-2222-4222-8222-222222222222'
  const nonce = '23232323-2323-4323-8323-232323232323'
  storage.setItem('nexus:google-guest-link:pending', JSON.stringify({ userId: guestId, nonce, createdAt: Date.now() }))
  const result = await processGoogleGuestLinkCallback({
    client: { auth: {
      getSession: async () => ({ data: { session: { user: { id: guestId } } }, error: null }),
      getUser: async () => ({ data: { user: null }, error: { message: 'private token detail' } }),
    } },
    authState: { session: { user: { id: guestId } }, isAuthenticated: true, isLoading: false },
    callbackUrl: `https://nexus.example/?code=pkce-code&nexus_google_link=${nonce}`,
    storage,
  })
  assert.equal(result.success, false)
  assert.match(result.error, /could not verify/)
  assert.equal(result.error.includes('private token detail'), false)
  assert.equal(storage.values.size, 0)
})

test('callback cancellation and provider errors clear only matching pending state', async () => {
  const guestId = '66666666-6666-4666-8666-666666666666'
  for (const [nonce, error] of [
    ['eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'access_denied'],
    ['ffffffff-ffff-4fff-8fff-ffffffffffff', 'server_error'],
  ]) {
    const storage = createMemoryStorage()
    storage.setItem('nexus:google-guest-link:pending', JSON.stringify({ userId: guestId, nonce, createdAt: Date.now() }))
    const result = await processGoogleGuestLinkCallback({
      client: { auth: { getUser: async () => { throw new Error('must not verify failed callback') } } },
      authState: { session: { user: { id: guestId } }, isAuthenticated: true, isLoading: false },
      callbackUrl: `https://nexus.example/?error=${error}&nexus_google_link=${nonce}`,
      storage,
    })
    assert.equal(result.success, false)
    assert.ok(result.error)
    assert.equal(storage.values.size, 0)
  }
})

test('normal auth callback does not consume a stale guest-link marker', async () => {
  const storage = createMemoryStorage()
  const nonce = '12121212-1212-4212-8212-121212121212'
  const raw = JSON.stringify({ userId: '77777777-7777-4777-8777-777777777777', nonce, createdAt: Date.now() })
  storage.setItem('nexus:google-guest-link:pending', raw)
  let userLookups = 0
  const result = await processGoogleGuestLinkCallback({
    client: { auth: { getUser: async () => { userLookups += 1 } } },
    authState: { isLoading: false },
    callbackUrl: 'https://nexus.example/?code=ordinary-login-code',
    storage,
  })
  assert.equal(result.pending, false)
  assert.equal(storage.values.get('nexus:google-guest-link:pending'), raw)
  assert.equal(userLookups, 0)
})

test('duplicate callback processing shares one verification promise', async () => {
  const storage = createMemoryStorage()
  const nonce = '13131313-1313-4313-8313-131313131313'
  const guestId = '88888888-8888-4888-8888-888888888888'
  storage.setItem('nexus:google-guest-link:pending', JSON.stringify({ userId: guestId, nonce, createdAt: Date.now() }))
  let finishUser
  let userLookups = 0
  const args = {
    client: { auth: {
      getSession: async () => ({ data: { session: { user: { id: guestId } } }, error: null }),
      getUser: () => {
        userLookups += 1
        return new Promise((resolve) => { finishUser = () => resolve({ data: { user: { id: guestId, is_anonymous: false } }, error: null }) })
      },
    } },
    authState: { session: { user: { id: guestId } }, isAuthenticated: true, isLoading: false },
    callbackUrl: `https://nexus.example/?code=pkce-code&nexus_google_link=${nonce}`,
    storage,
  }
  const first = processGoogleGuestLinkCallback(args)
  const second = processGoogleGuestLinkCallback(args)
  assert.equal(first, second)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(userLookups, 1)
  finishUser()
  assert.equal((await first).success, true)
  assert.equal((await second).success, true)
  const replay = await processGoogleGuestLinkCallback(args)
  assert.equal(replay.success, false)
  assert.match(replay.error, /could not be matched/)
})

test('callback reports storage read and removal failures instead of hiding them', async () => {
  const readNonce = '14141414-1414-4414-8414-141414141414'
  const callbackUrl = `https://nexus.example/?code=pkce-code&nexus_google_link=${readNonce}`
  const readFailure = await processGoogleGuestLinkCallback({
    client: {}, authState: { isLoading: false }, callbackUrl,
    storage: { getItem() { throw new Error('storage denied') }, removeItem() {} },
  })
  assert.match(readFailure.error, /could not be read safely/)

  const guestId = '99999999-9999-4999-8999-999999999999'
  const removeNonce = '15151515-1515-4515-8515-151515151515'
  const removeFailure = await processGoogleGuestLinkCallback({
    client: { auth: {
      getSession: async () => ({ data: { session: { user: { id: guestId } } }, error: null }),
      getUser: async () => ({ data: { user: { id: guestId, is_anonymous: false } }, error: null }),
    } },
    authState: { session: { user: { id: guestId } }, isAuthenticated: true, isLoading: false },
    callbackUrl: `https://nexus.example/?code=pkce-code&nexus_google_link=${removeNonce}`,
    storage: {
      getItem: () => JSON.stringify({ userId: guestId, nonce: removeNonce, createdAt: Date.now() }),
      removeItem() { throw new Error('storage denied') },
    },
  })
  assert.match(removeFailure.error, /could not be cleared safely/)
  assert.equal(removeFailure.success, false)
})

test('explicit guest-link cancellation clears its pending state safely', () => {
  const storage = createMemoryStorage()
  storage.setItem('nexus:google-guest-link:pending', '{}')
  assert.deepEqual(cancelPendingGoogleGuestLink(storage), { cancelled: true, error: null })
  assert.equal(storage.values.size, 0)
})

test('concurrent Google guest linking submissions share one request', async () => {
  const storage = createMemoryStorage()
  const guestId = '16161616-1616-4616-8616-161616161616'
  let resolveLink
  let linkCalls = 0
  const link = createGoogleGuestLinkAction({ auth: {
    getSession: async () => ({ data: { session: { user: { id: guestId, is_anonymous: true } } }, error: null }),
    linkIdentity: () => {
      linkCalls += 1
      return new Promise((resolve) => { resolveLink = () => resolve({ data: { url: 'https://provider.example/authorize' }, error: null }) })
    },
  } }, () => 'https://nexus.example', storage, () => '17171717-1717-4717-8717-171717171717')
  const first = link()
  const second = link()
  assert.equal(first, second)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(linkCalls, 1)
  resolveLink()
  await Promise.all([first, second])
})

const emailGuestId = 'a1234567-1111-4111-8111-a123456789ab'
const emailGuestNonce = 'b1234567-2222-4222-8222-b123456789ab'
const emailGuest = { id: emailGuestId, is_anonymous: true }
const permanentEmailGuest = {
  id: emailGuestId,
  email: 'guest@example.com',
  email_confirmed_at: '2026-10-01T12:00:00Z',
  is_anonymous: false,
}
const emailPendingRecord = (overrides = {}) => ({
  userId: emailGuestId,
  email: 'guest@example.com',
  nonce: emailGuestNonce,
  createdAt: Date.now(),
  status: 'pending',
  ...overrides,
})
const testEmailLinkAction = (...args) => createEmailGuestLinkAction(
  ...args.slice(0, 4),
  { lockManager: emailTestLocks, ...(args[4] || {}) },
)
const testEmailCallback = (args) => processEmailGuestLinkCallback({ ...args, lockManager: emailTestLocks })
const verifiedEmailRecord = (overrides = {}) => emailPendingRecord({
  status: 'email_verified',
  verifiedAt: Date.now(),
  ...overrides,
})

test('email pending-state expiry defaults to 90 minutes and never undercuts configured provider expiry plus margin', () => {
  assert.equal(resolveEmailGuestLinkTtlMs({}), 90 * 60 * 1000)
  assert.equal(resolveEmailGuestLinkTtlMs({
    VITE_SUPABASE_EMAIL_LINK_EXPIRY_SECONDS: '7200',
    VITE_NEXUS_EMAIL_LINK_TTL_SECONDS: '1800',
  }), (7200 + 300) * 1000)
  assert.equal(resolveEmailGuestLinkTtlMs({
    VITE_SUPABASE_EMAIL_LINK_EXPIRY_SECONDS: '3600',
    VITE_NEXUS_EMAIL_LINK_TTL_SECONDS: '10000',
  }), 10000 * 1000)
})

test('email pending-state expiry rejects malformed and excessively large configuration safely', () => {
  for (const invalid of ['', 'not-a-number', 'NaN', 'Infinity', '-1', '1e308', '2592001']) {
    const ttlMs = resolveEmailGuestLinkTtlMs({
      VITE_SUPABASE_EMAIL_LINK_EXPIRY_SECONDS: invalid,
      VITE_NEXUS_EMAIL_LINK_TTL_SECONDS: invalid,
    })
    assert.equal(ttlMs, 90 * 60 * 1000, `unexpected TTL for ${invalid}`)
    assert.ok(Number.isSafeInteger(ttlMs))
  }
  assert.equal(resolveEmailGuestLinkTtlMs({
    VITE_SUPABASE_EMAIL_LINK_EXPIRY_SECONDS: '2592000',
    VITE_NEXUS_EMAIL_LINK_TTL_SECONDS: '1800',
  }), (2592000 + 300) * 1000)
})

test('email guest linking is guest-only and calls updateUser with emailRedirectTo and nonce', async () => {
  const storage = createMemoryStorage()
  let updateArgs
  const action = testEmailLinkAction({ auth: {
    getSession: async () => ({ data: { session: { user: emailGuest } }, error: null }),
    updateUser: async (...args) => { updateArgs = args; return { data: {}, error: null } },
  } }, () => 'https://nexus.example', storage, () => emailGuestNonce)
  const result = await action(' guest@example.com ')
  assert.deepEqual(result, { error: null, verificationSent: true, email: 'guest@example.com' })
  assert.deepEqual(updateArgs[0], { email: 'guest@example.com' })
  assert.equal(updateArgs[1].emailRedirectTo, `https://nexus.example/?nexus_email_link=${emailGuestNonce}`)
  const pending = JSON.parse(storage.getItem('nexus:email-guest-link:pending'))
  assert.deepEqual(pending, { ...emailPendingRecord(), createdAt: pending.createdAt })
})

test('email guest linking rejects permanent, missing, and malformed sessions without calling updateUser', async () => {
  for (const session of [null, { user: { id: emailGuestId, is_anonymous: false } }, { user: { id: emailGuestId } }]) {
    let updateCalls = 0
    const action = testEmailLinkAction({ auth: {
      getSession: async () => ({ data: { session }, error: null }),
      updateUser: async () => { updateCalls += 1; return { data: {}, error: null } },
    } }, () => 'https://nexus.example', createMemoryStorage(), () => emailGuestNonce)
    assert.match((await action('guest@example.com')).error, /valid guest session/)
    assert.equal(updateCalls, 0)
  }
})

test('email guest linking preserves valid pending state and shares duplicate submissions', async () => {
  const storage = createMemoryStorage()
  const existing = emailPendingRecord({ email: 'first@example.com' })
  storage.setItem('nexus:email-guest-link:pending', JSON.stringify(existing))
  let calls = 0
  const blocked = testEmailLinkAction({ auth: {
    getSession: async () => ({ data: { session: { user: emailGuest } }, error: null }),
    updateUser: async () => { calls += 1; return { data: {}, error: null } },
  } }, () => 'https://nexus.example', storage, () => 'c1234567-3333-4333-8333-c123456789ab')
  assert.match((await blocked('second@example.com')).error, /already pending/)
  assert.deepEqual(JSON.parse(storage.getItem('nexus:email-guest-link:pending')), existing)
  assert.equal(calls, 0)

  const freshStorage = createMemoryStorage()
  let resolveUpdate
  const action = testEmailLinkAction({ auth: {
    getSession: async () => ({ data: { session: { user: emailGuest } }, error: null }),
    updateUser: () => { calls += 1; return new Promise((resolve) => { resolveUpdate = resolve }) },
  } }, () => 'https://nexus.example', freshStorage, () => 'd1234567-4444-4444-8444-d123456789ab')
  const first = action('same@example.com')
  const second = action('same@example.com')
  assert.equal(first, second)
  await new Promise((resolve) => setImmediate(resolve))
  resolveUpdate({ data: {}, error: null })
  await Promise.all([first, second])
})

test('email conflict is safe and does not expose provider details', async () => {
  const storage = createMemoryStorage()
  const action = testEmailLinkAction({ auth: {
    getSession: async () => ({ data: { session: { user: emailGuest } }, error: null }),
    updateUser: async () => ({ data: null, error: { code: 'email_exists', message: 'private account detail' } }),
  } }, () => 'https://nexus.example', storage, () => emailGuestNonce)
  const result = await action('used@example.com')
  assert.match(result.error, /already associated with an account/)
  assert.doesNotMatch(result.error, /private account detail/)
  assert.equal(storage.getItem('nexus:email-guest-link:pending'), null)
})

test('email callback waits for auth restoration and verifies UUID, email, confirmation, and anonymity', async () => {
  const storage = createMemoryStorage()
  storage.setItem('nexus:email-guest-link:pending', JSON.stringify(emailPendingRecord()))
  let lookups = 0
  const callbackUrl = `https://nexus.example/?code=pkce-code&nexus_email_link=${emailGuestNonce}`
  const client = { auth: {
    getSession: async () => ({ data: { session: { user: { id: emailGuestId } } }, error: null }),
    getUser: async () => { lookups += 1; return { data: { user: permanentEmailGuest }, error: null } },
  } }
  const waiting = await testEmailCallback({ client, authState: { isLoading: true }, callbackUrl, storage })
  assert.equal(waiting.waiting, true)
  const result = await testEmailCallback({
    client, authState: { isLoading: false, session: { user: { id: emailGuestId } }, isAuthenticated: true }, callbackUrl, storage,
  })
  assert.deepEqual(result, { pending: true, verified: true, userId: emailGuestId, email: 'guest@example.com', nonce: emailGuestNonce })
  assert.equal(lookups, 1)
  const verifiedRecord = JSON.parse(storage.getItem('nexus:email-guest-link:pending'))
  assert.equal(verifiedRecord.status, 'email_verified')
  assert.equal(verifiedRecord.userId, emailGuestId)
  assert.equal(verifiedRecord.email, 'guest@example.com')
  assert.ok(verifiedRecord.verifiedAt)
})

test('email callback accepts the exact expiry boundary and rejects immediately after it', async () => {
  const callbackUrl = `https://nexus.example/?code=pkce-code&nexus_email_link=${emailGuestNonce}`
  const authState = { isLoading: false, isAuthenticated: true, session: { user: { id: emailGuestId } } }
  const client = { auth: {
    getSession: async () => ({ data: { session: { user: { id: emailGuestId } } }, error: null }),
    getUser: async () => ({ data: { user: permanentEmailGuest }, error: null }),
  } }
  const ttlMs = 60_000
  const boundaryStorage = createMemoryStorage()
  boundaryStorage.setItem('nexus:email-guest-link:pending', JSON.stringify(emailPendingRecord({ createdAt: 1000 })))
  assert.equal((await testEmailCallback({ client, authState, callbackUrl, storage: boundaryStorage, now: 1000 + ttlMs, ttlMs })).verified, true)

  const expiredStorage = createMemoryStorage()
  expiredStorage.setItem('nexus:email-guest-link:pending', JSON.stringify(emailPendingRecord({ createdAt: 1000 })))
  const expired = await testEmailCallback({ client, authState, callbackUrl, storage: expiredStorage, now: 1001 + ttlMs, ttlMs })
  assert.equal(expired.verified, undefined)
  assert.match(expired.error, /expired/)
  assert.equal(expiredStorage.getItem('nexus:email-guest-link:pending'), null)
})

test('email callback rejects replay, mismatched nonce, expired state, and mismatched email', async () => {
  const callbackUrl = `https://nexus.example/?code=pkce-code&nexus_email_link=${emailGuestNonce}`
  const authState = { isLoading: false, isAuthenticated: true, session: { user: { id: emailGuestId } } }
  const client = { auth: {
    getSession: async () => ({ data: { session: { user: { id: emailGuestId } } }, error: null }),
    getUser: async () => ({ data: { user: permanentEmailGuest }, error: null }),
  } }
  const replayStorage = createMemoryStorage()
  const firstRecord = emailPendingRecord()
  replayStorage.setItem('nexus:email-guest-link:pending', JSON.stringify(firstRecord))
  assert.equal((await testEmailCallback({ client, authState, callbackUrl, storage: replayStorage })).verified, true)
  assert.match((await testEmailCallback({ client, authState, callbackUrl, storage: replayStorage })).error, /already been consumed/)

  for (const record of [
    { ...firstRecord, nonce: 'e1234567-5555-4555-8555-e123456789ab' },
    { ...firstRecord, createdAt: Date.now() - 2 * 60 * 60 * 1000 },
    { ...firstRecord, email: 'other@example.com' },
  ]) {
    const storage = createMemoryStorage()
    storage.setItem('nexus:email-guest-link:pending', JSON.stringify(record))
    const result = await testEmailCallback({ client, authState, callbackUrl, storage })
    assert.equal(result.verified, undefined)
    assert.ok(result.error)
  }
})

test('email callback requires explicit permanent status and confirmed matching identity', async () => {
  const callbackUrl = `https://nexus.example/?code=pkce-code&nexus_email_link=${emailGuestNonce}`
  for (const user of [
    { ...permanentEmailGuest, id: 'f1234567-6666-4666-8666-f123456789ab' },
    { ...permanentEmailGuest, email: 'wrong@example.com' },
    { ...permanentEmailGuest, email_confirmed_at: null },
    { ...permanentEmailGuest, is_anonymous: true },
    { ...permanentEmailGuest, is_anonymous: null },
    { ...permanentEmailGuest, is_anonymous: undefined },
  ]) {
    const storage = createMemoryStorage()
    storage.setItem('nexus:email-guest-link:pending', JSON.stringify(emailPendingRecord()))
    const result = await testEmailCallback({
      client: { auth: {
        getSession: async () => ({ data: { session: { user: { id: emailGuestId } } }, error: null }),
        getUser: async () => ({ data: { user }, error: null }),
      } },
      authState: { isLoading: false, isAuthenticated: true, session: { user: { id: emailGuestId } } },
      callbackUrl, storage,
    })
    assert.equal(result.verified, undefined)
    assert.ok(result.error || result.waitingVerification)
  }
})

test('email callback safely reports malformed callback state and storage failures', async () => {
  const callbackUrl = `https://nexus.example/?code=pkce-code&nexus_email_link=${emailGuestNonce}`
  const noStore = await testEmailCallback({
    client: {}, authState: {}, callbackUrl,
    storage: { getItem() { throw new Error('storage denied') } },
  })
  assert.match(noStore.error, /could not be read safely/)
  const malformed = createMemoryStorage()
  malformed.setItem('nexus:email-guest-link:pending', '{bad json')
  assert.match((await testEmailCallback({ client: {}, authState: {}, callbackUrl, storage: malformed })).error, /invalid/)
  assert.equal(malformed.getItem('nexus:email-guest-link:pending'), null)
  const missingNonce = await testEmailCallback({
    client: {}, authState: {}, callbackUrl: 'https://nexus.example/?code=ordinary-login-code', storage: createMemoryStorage(),
  })
  assert.equal(missingNonce.pending, false)

  const removalFailure = createMemoryStorage()
  removalFailure.setItem('nexus:email-guest-link:pending', JSON.stringify(emailPendingRecord()))
  removalFailure.setItem = () => { throw new Error('storage denied') }
  const verifiedButNotCleared = await testEmailCallback({
    client: { auth: {
      getSession: async () => ({ data: { session: { user: { id: emailGuestId } } }, error: null }),
      getUser: async () => ({ data: { user: permanentEmailGuest }, error: null }),
    } },
    authState: { isLoading: false, isAuthenticated: true, session: { user: { id: emailGuestId } } }, callbackUrl, storage: removalFailure,
  })
  assert.match(verifiedButNotCleared.error, /could not be saved safely/)
})

test('concurrent email callback processing shares in-flight verification only', async () => {
  const storage = createMemoryStorage()
  storage.setItem('nexus:email-guest-link:pending', JSON.stringify(emailPendingRecord()))
  let resolveUser
  let calls = 0
  const args = {
    client: { auth: {
      getSession: async () => ({ data: { session: { user: { id: emailGuestId } } }, error: null }),
      getUser: () => { calls += 1; return new Promise((resolve) => { resolveUser = () => resolve({ data: { user: permanentEmailGuest }, error: null }) }) },
    } },
    authState: { isLoading: false, isAuthenticated: true, session: { user: { id: emailGuestId } } },
    callbackUrl: `https://nexus.example/?code=pkce-code&nexus_email_link=${emailGuestNonce}`,
    storage,
  }
  const first = testEmailCallback(args)
  const second = testEmailCallback(args)
  assert.equal(first, second)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(calls, 1)
  resolveUser()
  assert.equal((await first).verified, true)
  const replay = await testEmailCallback(args)
  assert.equal(replay.verified, undefined)
  assert.ok(replay.error)
})

test('email conversion restores after refresh only after fresh getUser validation', async () => {
  const storage = createMemoryStorage()
  storage.setItem('nexus:email-guest-link:pending', JSON.stringify(verifiedEmailRecord()))
  let calls = 0
  const result = await restoreVerifiedEmailGuestConversion({
    client: { auth: {
      getSession: async () => ({ data: { session: { user: { id: emailGuestId } } }, error: null }),
      getUser: async () => { calls += 1; return { data: { user: permanentEmailGuest }, error: null } },
    } },
    authState: { isLoading: false, isAuthenticated: true, session: { user: { id: emailGuestId } } },
    storage, lockManager: emailTestLocks,
  })
  assert.equal(result.verified, true)
  assert.equal(result.userId, emailGuestId)
  assert.equal(calls, 1)
})

test('refresh before email confirmation keeps pending state without exposing password setup', async () => {
  const storage = createMemoryStorage()
  storage.setItem('nexus:email-guest-link:pending', JSON.stringify(emailPendingRecord()))
  const result = await restoreVerifiedEmailGuestConversion({
    client: { auth: {
      getSession: async () => ({ data: { session: { user: { id: emailGuestId, is_anonymous: true } } }, error: null }),
      getUser: async () => ({ data: { user: { id: emailGuestId, email: null, is_anonymous: true } }, error: null }),
    } },
    authState: { isLoading: false, isAuthenticated: true, session: { user: { id: emailGuestId, is_anonymous: true } } },
    storage, lockManager: emailTestLocks,
  })
  assert.equal(result.verified, undefined)
  assert.equal(result.waitingVerification, true)
  assert.ok(storage.getItem('nexus:email-guest-link:pending'))
})

test('restored password setup rejects wrong UUID, email, missing confirmation, and anonymous identity', async () => {
  for (const scenario of [
    { sessionId: 'f1234567-6666-4666-8666-f123456789ab', user: permanentEmailGuest },
    { sessionId: emailGuestId, user: { ...permanentEmailGuest, id: 'f1234567-6666-4666-8666-f123456789ab' } },
    { sessionId: emailGuestId, user: { ...permanentEmailGuest, email: 'other@example.com' } },
    { sessionId: emailGuestId, user: { ...permanentEmailGuest, email_confirmed_at: null } },
    { sessionId: emailGuestId, user: { ...permanentEmailGuest, is_anonymous: true } },
    { sessionId: emailGuestId, user: { ...permanentEmailGuest, is_anonymous: null } },
  ]) {
    const storage = createMemoryStorage()
    storage.setItem('nexus:email-guest-link:pending', JSON.stringify(verifiedEmailRecord()))
    const result = await restoreVerifiedEmailGuestConversion({
      client: { auth: {
        getSession: async () => ({ data: { session: { user: { id: scenario.sessionId } } }, error: null }),
        getUser: async () => ({ data: { user: scenario.user }, error: null }),
      } },
      authState: { isLoading: false, isAuthenticated: true, session: { user: { id: scenario.sessionId } } },
      storage, lockManager: emailTestLocks,
    })
    assert.equal(result.verified, undefined)
  }
})

test('verified conversion state expires from its verification timestamp and is cleaned', async () => {
  const storage = createMemoryStorage()
  storage.setItem('nexus:email-guest-link:pending', JSON.stringify(verifiedEmailRecord({ verifiedAt: 1000, createdAt: 1000 })))
  const result = await restoreVerifiedEmailGuestConversion({
    client: {}, authState: { isLoading: false }, storage, lockManager: emailTestLocks,
    now: 1000 + 60_001, ttlMs: 60_000,
  })
  assert.match(result.error, /expired/)
  assert.equal(storage.getItem('nexus:email-guest-link:pending'), null)
})

test('email callback mismatch never removes a different nonce record', async () => {
  const storage = createMemoryStorage()
  const record = emailPendingRecord({ nonce: 'c1234567-3333-4333-8333-c123456789ab' })
  storage.setItem('nexus:email-guest-link:pending', JSON.stringify(record))
  const result = await testEmailCallback({
    client: {}, authState: {},
    callbackUrl: `https://nexus.example/?code=pkce-code&nexus_email_link=${emailGuestNonce}`,
    storage,
  })
  assert.match(result.error, /does not match/)
  assert.deepEqual(JSON.parse(storage.getItem('nexus:email-guest-link:pending')), record)
})

test('independent email attempts serialize across tabs and cannot replace pending state', async () => {
  const storage = createMemoryStorage()
  let resolveUpdate
  let updateCalls = 0
  const client = { auth: {
    getSession: async () => ({ data: { session: { user: emailGuest } }, error: null }),
    updateUser: () => { updateCalls += 1; return new Promise((resolve) => { resolveUpdate = resolve }) },
  } }
  const first = testEmailLinkAction(client, () => 'https://nexus.example', storage, () => emailGuestNonce)
  const second = testEmailLinkAction(client, () => 'https://nexus.example', storage, () => 'c1234567-3333-4333-8333-c123456789ab')
  const firstRequest = first('first@example.com')
  await new Promise((resolve) => setImmediate(resolve))
  const secondRequest = second('second@example.com')
  resolveUpdate({ data: {}, error: null })
  assert.equal((await firstRequest).verificationSent, true)
  assert.match((await secondRequest).error, /already pending/)
  assert.equal(updateCalls, 1)
  assert.equal(JSON.parse(storage.getItem('nexus:email-guest-link:pending')).nonce, emailGuestNonce)
})

test('email linking fails closed when cross-tab Web Locks are unavailable', async () => {
  let updateCalls = 0
  const action = createEmailGuestLinkAction({ auth: {
    getSession: async () => ({ data: { session: { user: emailGuest } }, error: null }),
    updateUser: async () => { updateCalls += 1; return { data: {}, error: null } },
  } }, () => 'https://nexus.example', createMemoryStorage(), () => emailGuestNonce, { lockManager: null })
  assert.match((await action('guest@example.com')).error, /cannot safely coordinate/)
  assert.equal(updateCalls, 0)
})

test('password setup is blocked until verified and rechecks the same identity after update', async () => {
  let updateArgs
  let users = 0
  const client = { auth: {
    getSession: async () => ({ data: { session: { user: { id: emailGuestId } } }, error: null }),
    getUser: async () => { users += 1; return { data: { user: permanentEmailGuest }, error: null } },
    updateUser: async (...args) => { updateArgs = args; return { data: {}, error: null } },
  } }
  const passwordStorage = createMemoryStorage()
  passwordStorage.setItem('nexus:email-guest-link:pending', JSON.stringify(verifiedEmailRecord()))
  const action = createEmailGuestPasswordAction(client, { storage: passwordStorage, lockManager: emailTestLocks })
  assert.match((await action.submit('long-password')).error, /Verify your email/)
  action.setVerifiedIdentity({ userId: emailGuestId, email: 'guest@example.com', nonce: emailGuestNonce })
  const result = await action.submit('long-password')
  assert.equal(result.success, true)
  assert.deepEqual(updateArgs, [{ password: 'long-password' }])
  assert.equal(users, 2)
  assert.equal(passwordStorage.getItem('nexus:email-guest-link:pending'), null)
  assert.equal((await action.submit('long-password')).error, 'Verify your email before setting a password.')
})

test('simultaneous password setup calls share one update and receive the same result', async () => {
  let resolveUpdate
  let updateCalls = 0
  const updateArgs = []
  const client = { auth: {
    getSession: async () => ({ data: { session: { user: { id: emailGuestId } } }, error: null }),
    getUser: async () => ({ data: { user: permanentEmailGuest }, error: null }),
    updateUser: (...args) => {
      updateCalls += 1
      updateArgs.push(args)
      return new Promise((resolve) => { resolveUpdate = resolve })
    },
  } }
  const passwordStorage = createMemoryStorage()
  passwordStorage.setItem('nexus:email-guest-link:pending', JSON.stringify(verifiedEmailRecord()))
  const action = createEmailGuestPasswordAction(client, { storage: passwordStorage, lockManager: emailTestLocks })
  action.setVerifiedIdentity({ userId: emailGuestId, email: 'guest@example.com', nonce: emailGuestNonce })

  const first = action.submit('long-password')
  const second = action.submit('long-password')
  assert.strictEqual(second, first)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(updateCalls, 1)
  assert.deepEqual(updateArgs, [[{ password: 'long-password' }]])
  resolveUpdate({ data: {}, error: null })

  const [firstResult, secondResult] = await Promise.all([first, second])
  assert.deepEqual(firstResult, { error: null, success: true, userId: emailGuestId })
  assert.deepEqual(secondResult, firstResult)
  assert.equal(passwordStorage.getItem('nexus:email-guest-link:pending'), null)
})

test('app-level controller processes an email verification callback independent of page selection', async () => {
  const storage = createMemoryStorage()
  storage.setItem('nexus:email-guest-link:pending', JSON.stringify(emailPendingRecord()))
  const controller = createAuthStateController({ auth: {
    getSession: async () => ({ data: { session: { user: { id: emailGuestId, is_anonymous: false } } }, error: null }),
    getUser: async () => ({ data: { user: permanentEmailGuest }, error: null }),
    onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
  } }, null, {
    callbackUrl: `https://nexus.example/?code=pkce-code&nexus_email_link=${emailGuestNonce}`,
    storage,
    lockManager: emailTestLocks,
  })
  await controller.start()
  assert.equal(controller.getSnapshot().emailGuestLinkResult?.verified, true)
  assert.equal(controller.getSnapshot().userId, emailGuestId)
  assert.equal(controller.setEmailGuestPassword instanceof Function, true)
  controller.stop()
})

test('auth controller restores verified email password setup after a page refresh', async () => {
  const storage = createMemoryStorage()
  storage.setItem('nexus:email-guest-link:pending', JSON.stringify(verifiedEmailRecord()))
  let userChecks = 0
  const controller = createAuthStateController({ auth: {
    getSession: async () => ({ data: { session: { user: { id: emailGuestId, is_anonymous: false } } }, error: null }),
    getUser: async () => { userChecks += 1; return { data: { user: permanentEmailGuest }, error: null } },
    onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
  } }, null, { callbackUrl: 'https://nexus.example/', storage, lockManager: emailTestLocks })
  await controller.start()
  assert.equal(controller.getSnapshot().emailGuestLinkResult?.verified, true)
  assert.equal(controller.getSnapshot().emailGuestLinkResult?.email, 'guest@example.com')
  assert.equal(userChecks, 1)
  controller.stop()
})
