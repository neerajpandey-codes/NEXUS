import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createAuthStateController, initialAuthState } from './AuthContext.js'

const tick = () => new Promise((resolve) => setImmediate(resolve))

function mockSupabaseClient(
  getSession = async () => ({ data: { session: null }, error: null }),
  signInAnonymously = async () => ({ data: { session: null }, error: null }),
) {
  let authListener
  let unsubscribeCount = 0
  let signInCalls = 0
  return {
    client: {
      auth: {
        getSession,
        signInAnonymously: (...args) => {
          signInCalls += 1
          return signInAnonymously(...args)
        },
        onAuthStateChange(callback) {
          authListener = callback
          return { data: { subscription: { unsubscribe: () => { unsubscribeCount += 1 } } } }
        },
      },
    },
    emit(event, session) {
      authListener?.(event, session)
    },
    get unsubscribeCount() {
      return unsubscribeCount
    },
    get signInCalls() {
      return signInCalls
    },
  }
}

test('auth state starts loading until the saved session is restored', async () => {
  let resolveSession
  const mock = mockSupabaseClient(() => new Promise((resolve) => { resolveSession = resolve }))
  const controller = createAuthStateController(mock.client)
  const observed = []
  controller.subscribe((state) => observed.push(state))

  controller.start()
  assert.deepEqual(controller.getSnapshot(), initialAuthState)
  await tick()
  resolveSession({ data: { session: null }, error: null })
  await tick()

  assert.equal(controller.getSnapshot().isLoading, false)
  assert.equal(controller.getSnapshot().isAuthenticated, false)
  assert.equal(observed.length, 1)
  controller.stop()
})

test('restores a permanent authenticated session', async () => {
  const session = { access_token: 'test-token', user: { id: 'user-123', is_anonymous: false } }
  const mock = mockSupabaseClient(async () => ({ data: { session }, error: null }))
  const controller = createAuthStateController(mock.client)

  controller.start()
  await tick()

  assert.equal(controller.getSnapshot().session, session)
  assert.equal(controller.getSnapshot().user, session.user)
  assert.equal(controller.getSnapshot().userId, 'user-123')
  assert.equal(controller.getSnapshot().isAnonymous, false)
  assert.equal(controller.getSnapshot().isAuthenticated, true)
  assert.equal(controller.getSnapshot().isLoading, false)
  controller.stop()
})

test('restores an anonymous authenticated session', async () => {
  const session = { access_token: 'test-token', user: { id: 'guest-123', is_anonymous: true } }
  const mock = mockSupabaseClient(async () => ({ data: { session }, error: null }))
  const controller = createAuthStateController(mock.client)

  controller.start()
  await tick()

  assert.equal(controller.getSnapshot().userId, 'guest-123')
  assert.equal(controller.getSnapshot().isAnonymous, true)
  assert.equal(controller.getSnapshot().isAuthenticated, true)
  controller.stop()
})

test('malformed anonymous claim remains unknown instead of being treated as permanent', async () => {
  const session = { user: { id: 'user-without-claim' } }
  const controller = createAuthStateController({ auth: {
    getSession: async () => ({ data: { session }, error: null }),
    onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
  } })
  await controller.start()
  assert.equal(controller.getSnapshot().isAnonymous, null)
  controller.stop()
})

test('app-level controller handles the OAuth callback while Dashboard is the selected page', async () => {
  const storage = new Map()
  const guestId = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa'
  const nonce = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb'
  storage.set('nexus:google-guest-link:pending', JSON.stringify({ userId: guestId, nonce, createdAt: Date.now() }))
  const session = { user: { id: guestId, is_anonymous: false } }
  let userLookups = 0
  const client = { auth: {
    getSession: async () => ({ data: { session }, error: null }),
    getUser: async () => {
      userLookups += 1
      return { data: { user: { id: guestId, is_anonymous: false } }, error: null }
    },
    onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
  } }
  const controller = createAuthStateController(client, null, {
    callbackUrl: `https://nexus.example/?code=pkce-code&nexus_google_link=${nonce}`,
    storage: {
      getItem: (key) => storage.get(key) ?? null,
      removeItem: (key) => storage.delete(key),
      setItem: (key, value) => storage.set(key, value),
    },
  })
  await controller.start()
  assert.equal(userLookups, 1)
  assert.deepEqual(controller.getSnapshot().googleGuestLinkResult, {
    success: true,
    message: 'Google is linked to this guest account. Your NEXUS user ID is unchanged.',
  })
  assert.equal(storage.size, 0)
  controller.stop()
})

test('StrictMode-style controller remounts share one callback verification', async () => {
  const storage = new Map()
  const guestId = 'cccccccc-3333-4333-8333-cccccccccccc'
  const nonce = 'dddddddd-4444-4444-8444-dddddddddddd'
  storage.set('nexus:google-guest-link:pending', JSON.stringify({ userId: guestId, nonce, createdAt: Date.now() }))
  let finishUser
  let userLookups = 0
  const session = { user: { id: guestId } }
  const client = { auth: {
    getSession: async () => ({ data: { session }, error: null }),
    getUser: () => {
      userLookups += 1
      return new Promise((resolve) => { finishUser = () => resolve({ data: { user: { id: guestId, is_anonymous: false } }, error: null }) })
    },
    onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
  } }
  const callbackOptions = {
    callbackUrl: `https://nexus.example/?code=pkce-code&nexus_google_link=${nonce}`,
    storage: {
      getItem: (key) => storage.get(key) ?? null,
      removeItem: (key) => storage.delete(key),
      setItem: (key, value) => storage.set(key, value),
    },
  }
  const first = createAuthStateController(client, null, callbackOptions)
  const second = createAuthStateController(client, null, callbackOptions)
  const firstStart = first.start()
  const secondStart = second.start()
  await tick()
  assert.equal(userLookups, 1)
  first.stop()
  finishUser()
  await Promise.all([firstStart, secondStart])
  assert.equal(second.getSnapshot().googleGuestLinkResult?.success, true)
  second.stop()
})

test('authentication state changes update the current user', async () => {
  const mock = mockSupabaseClient()
  const controller = createAuthStateController(mock.client)
  controller.start()
  await tick()

  const session = { user: { id: 'new-user', is_anonymous: false } }
  mock.emit('SIGNED_IN', session)

  assert.equal(controller.getSnapshot().session, session)
  assert.equal(controller.getSnapshot().userId, 'new-user')
  assert.equal(controller.getSnapshot().isAuthenticated, true)
  assert.equal(controller.getSnapshot().isLoading, false)

  mock.emit('SIGNED_OUT', null)
  assert.equal(controller.getSnapshot().session, null)
  assert.equal(controller.getSnapshot().userId, null)
  assert.equal(controller.getSnapshot().isAuthenticated, false)
  controller.stop()
})

test('new auth events take precedence over a pending session restoration', async () => {
  let resolveSession
  const mock = mockSupabaseClient(() => new Promise((resolve) => { resolveSession = resolve }))
  const controller = createAuthStateController(mock.client)
  controller.start()
  await tick()

  const latestSession = { user: { id: 'latest-user', is_anonymous: false } }
  mock.emit('SIGNED_IN', latestSession)
  resolveSession({ data: { session: { user: { id: 'stale-user', is_anonymous: true } } }, error: null })
  await tick()

  assert.equal(controller.getSnapshot().userId, 'latest-user')
  assert.equal(controller.getSnapshot().isAnonymous, false)
  controller.stop()
})

test('missing Supabase configuration resolves safely without a session', () => {
  const controller = createAuthStateController(null, 'Supabase is not configured.')
  controller.start()

  assert.equal(controller.getSnapshot().isLoading, false)
  assert.equal(controller.getSnapshot().isAuthenticated, false)
  assert.equal(controller.getSnapshot().error, 'Supabase is not configured.')
  controller.stop()
})

test('session restoration errors are safely surfaced without credential details', async () => {
  const mock = mockSupabaseClient(async () => { throw new Error('sensitive provider detail') })
  const controller = createAuthStateController(mock.client)
  controller.start()
  await tick()

  assert.equal(controller.getSnapshot().isLoading, false)
  assert.equal(controller.getSnapshot().userId, null)
  assert.equal(controller.getSnapshot().error, 'Unable to restore the saved authentication session.')
  assert.equal(controller.getSnapshot().error.includes('sensitive'), false)
  controller.stop()
})

test('stopping the controller unsubscribes and prevents late updates', async () => {
  const mock = mockSupabaseClient()
  const controller = createAuthStateController(mock.client)
  let notifications = 0
  controller.subscribe(() => { notifications += 1 })
  controller.start()
  await tick()
  const beforeStop = notifications

  controller.stop()
  mock.emit('SIGNED_IN', { user: { id: 'ignored-user', is_anonymous: false } })

  assert.equal(mock.unsubscribeCount, 1)
  assert.equal(notifications, beforeStop)
})

test('guest sign-in creates an anonymous session and subscription updates context', async () => {
  let mock
  const session = { access_token: 'guest-token', user: { id: 'new-guest', is_anonymous: true } }
  mock = mockSupabaseClient(undefined, async () => {
    mock.emit('SIGNED_IN', session)
    return { data: { user: session.user, session }, error: null }
  })
  const controller = createAuthStateController(mock.client)
  controller.start()
  await tick()

  const result = await controller.signInAsGuest()

  assert.equal(mock.signInCalls, 1)
  assert.equal(result.error, null)
  assert.equal(result.session, session)
  assert.equal(controller.getSnapshot().userId, 'new-guest')
  assert.equal(controller.getSnapshot().isAnonymous, true)
  assert.equal(controller.getSnapshot().isAuthenticated, true)
  assert.equal(controller.getSnapshot().isLoading, false)
  controller.stop()
})

test('guest sign-in returns an existing permanent session without creating a guest', async () => {
  const session = { user: { id: 'permanent-user', is_anonymous: false } }
  const mock = mockSupabaseClient(async () => ({ data: { session }, error: null }))
  const controller = createAuthStateController(mock.client)
  controller.start()
  await tick()

  const result = await controller.signInAsGuest()

  assert.equal(result.session, session)
  assert.equal(result.alreadyAuthenticated, true)
  assert.equal(mock.signInCalls, 0)
  assert.equal(controller.getSnapshot().isAnonymous, false)
  controller.stop()
})

test('guest sign-in returns an existing anonymous session without creating another', async () => {
  const session = { user: { id: 'existing-guest', is_anonymous: true } }
  const mock = mockSupabaseClient(async () => ({ data: { session }, error: null }))
  const controller = createAuthStateController(mock.client)
  controller.start()
  await tick()

  const result = await controller.signInAsGuest()

  assert.equal(result.session, session)
  assert.equal(result.alreadyAuthenticated, true)
  assert.equal(mock.signInCalls, 0)
  assert.equal(controller.getSnapshot().userId, 'existing-guest')
  controller.stop()
})

test('guest sign-in safely reports provider failures', async () => {
  const mock = mockSupabaseClient(undefined, async () => ({
    data: { session: null },
    error: { message: 'private provider detail containing a secret' },
  }))
  const controller = createAuthStateController(mock.client)
  controller.start()
  await tick()

  const result = await controller.signInAsGuest()

  assert.equal(result.error, 'Unable to start a guest session. Please try again.')
  assert.equal(controller.getSnapshot().error, result.error)
  assert.equal(result.error.includes('private provider detail'), false)
  assert.equal(result.error.includes('secret'), false)
  assert.equal(controller.getSnapshot().isLoading, false)
  controller.stop()
})

test('disabled anonymous sign-in returns a specific safe message', async () => {
  const mock = mockSupabaseClient(undefined, async () => ({
    data: { session: null },
    error: { code: 'anonymous_provider_disabled', message: 'internal provider response' },
  }))
  const controller = createAuthStateController(mock.client)
  controller.start()
  await tick()

  const result = await controller.signInAsGuest()

  assert.equal(result.error, 'Guest access is not enabled for this project.')
  assert.equal(result.error.includes('internal provider response'), false)
  controller.stop()
})

test('concurrent guest sign-in calls share one request', async () => {
  let mock
  let resolveSignIn
  const session = { user: { id: 'single-guest', is_anonymous: true } }
  mock = mockSupabaseClient(undefined, () => new Promise((resolve) => {
    resolveSignIn = () => {
      mock.emit('SIGNED_IN', session)
      resolve({ data: { session }, error: null })
    }
  }))
  const controller = createAuthStateController(mock.client)
  controller.start()
  await tick()

  const first = controller.signInAsGuest()
  const second = controller.signInAsGuest()
  assert.equal(mock.signInCalls, 1)
  assert.equal(controller.getSnapshot().isLoading, true)

  resolveSignIn()
  const [firstResult, secondResult] = await Promise.all([first, second])
  assert.equal(firstResult.session, session)
  assert.equal(secondResult.session, session)
  assert.equal(mock.signInCalls, 1)
  assert.equal(controller.getSnapshot().userId, 'single-guest')
  controller.stop()
})

test('guest sign-in waits for session restoration before creating an account', async () => {
  let resolveSession
  const session = { user: { id: 'restored-user', is_anonymous: false } }
  const mock = mockSupabaseClient(() => new Promise((resolve) => { resolveSession = resolve }))
  const controller = createAuthStateController(mock.client)
  controller.start()
  await tick()

  const signIn = controller.signInAsGuest()
  assert.equal(mock.signInCalls, 0)
  resolveSession({ data: { session }, error: null })
  const result = await signIn

  assert.equal(result.session, session)
  assert.equal(result.alreadyAuthenticated, true)
  assert.equal(mock.signInCalls, 0)
  controller.stop()
})

test('guest sign-in handles missing Supabase configuration safely', async () => {
  const controller = createAuthStateController(null, 'Supabase is not configured.')
  controller.start()

  const result = await controller.signInAsGuest()

  assert.equal(result.session, null)
  assert.equal(result.error, 'Guest access is unavailable because authentication is not configured.')
  assert.equal(controller.getSnapshot().error, result.error)
  controller.stop()
})

test('sign out clears AuthContext identity and transient results without deleting browser data', async () => {
  const session = { user: { id: 'user-signout', is_anonymous: false } }
  let listener
  let signOutCalls = 0
  const controller = createAuthStateController({ auth: {
    getSession: async () => ({ data: { session }, error: null }),
    onAuthStateChange: (callback) => { listener = callback; return { data: { subscription: { unsubscribe() {} } } } },
    signOut: async () => { signOutCalls += 1; listener('SIGNED_OUT', null); return { error: null } },
  } })
  controller.start()
  await tick()

  const result = await controller.signOut()

  assert.equal(result.success, true)
  assert.equal(signOutCalls, 1)
  assert.equal(controller.getSnapshot().userId, null)
  assert.equal(controller.getSnapshot().isAuthenticated, false)
  assert.equal(controller.getSnapshot().signOutResult.success, true)
})

test('failed sign out returns a safe error and preserves the current session', async () => {
  const session = { user: { id: 'user-signout-failure', is_anonymous: false } }
  const controller = createAuthStateController({ auth: {
    getSession: async () => ({ data: { session }, error: null }),
    onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
    signOut: async () => ({ error: { message: 'private token-bearing provider response' } }),
  } })
  controller.start()
  await tick()

  const result = await controller.signOut()
  assert.match(result.error, /could not sign you out/)
  assert.doesNotMatch(result.error, /private token|provider response/)
  assert.equal(controller.getSnapshot().userId, session.user.id)
  assert.equal(controller.getSnapshot().isAuthenticated, true)
})

test('profile name updates persist through Supabase metadata and publish the updated user', async () => {
  const originalUser = { id: 'profile-user', is_anonymous: false, user_metadata: { name: 'Old name' } }
  const session = { user: originalUser }
  const updateUser = async (attributes) => ({
    data: { user: { ...originalUser, user_metadata: attributes.data } },
    error: null,
  })
  const controller = createAuthStateController({ auth: {
    getSession: async () => ({ data: { session }, error: null }),
    onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
    updateUser,
  } })
  controller.start()
  await tick()

  const result = await controller.updateProfileName('  New name  ')

  assert.deepEqual(result, { success: true, displayName: 'New name' })
  assert.equal(controller.getSnapshot().user.user_metadata.full_name, 'New name')
  assert.equal(controller.getSnapshot().userId, originalUser.id)
  controller.stop()
})

test('profile name validation and provider failures return safe errors', async () => {
  let updateCalls = 0
  const session = { user: { id: 'profile-error-user', is_anonymous: true } }
  const controller = createAuthStateController({ auth: {
    getSession: async () => ({ data: { session }, error: null }),
    onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
    updateUser: async () => { updateCalls += 1; return { error: { message: 'sensitive upstream information' } } },
  } })
  controller.start()
  await tick()

  assert.match((await controller.updateProfileName('  ')).error, /1 to 80 characters/)
  assert.match((await controller.updateProfileName('x'.repeat(81))).error, /1 to 80 characters/)
  const result = await controller.updateProfileName('Guest display name')
  assert.match(result.error, /could not be updated/)
  assert.doesNotMatch(result.error, /sensitive upstream information/)
  assert.equal(updateCalls, 1)
  assert.equal(controller.getSnapshot().userId, session.user.id)
  controller.stop()
})

test('concurrent profile updates share one Supabase request', async () => {
  const originalUser = { id: 'profile-concurrent-user', is_anonymous: false }
  const session = { user: originalUser }
  let updateCalls = 0
  let resolveUpdate
  const controller = createAuthStateController({ auth: {
    getSession: async () => ({ data: { session }, error: null }),
    onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
    updateUser: async () => {
      updateCalls += 1
      return new Promise((resolve) => { resolveUpdate = resolve })
    },
  } })
  controller.start()
  await tick()

  const first = controller.updateProfileName('Saved name')
  const second = controller.updateProfileName('Ignored concurrent name')
  assert.equal(updateCalls, 1)
  resolveUpdate({ data: { user: { ...originalUser, user_metadata: { full_name: 'Saved name' } } }, error: null })
  const [firstResult, secondResult] = await Promise.all([first, second])
  assert.deepEqual(firstResult, { success: true, displayName: 'Saved name' })
  assert.deepEqual(secondResult, firstResult)
  assert.equal(controller.getSnapshot().user.user_metadata.full_name, 'Saved name')
  controller.stop()
})

test('password recovery requires the Supabase recovery event and shares concurrent updates', async () => {
  const session = { user: { id: 'recovery-user', is_anonymous: false } }
  let listener
  let updateCalls = 0
  let resolveUpdate
  const controller = createAuthStateController({ auth: {
    getSession: async () => ({ data: { session }, error: null }),
    onAuthStateChange: (callback) => { listener = callback; return { data: { subscription: { unsubscribe() {} } } } },
    updateUser: async () => { updateCalls += 1; return new Promise((resolve) => { resolveUpdate = resolve }) },
  } })
  controller.start()
  await tick()

  assert.match((await controller.completePasswordRecovery('new-password-123')).error, /recovery link/)
  listener('PASSWORD_RECOVERY', session)
  const first = controller.completePasswordRecovery('new-password-123')
  const second = controller.completePasswordRecovery('new-password-123')
  assert.equal(updateCalls, 1)
  resolveUpdate({ error: null })
  const [firstResult, secondResult] = await Promise.all([first, second])
  assert.deepEqual(firstResult, { success: true })
  assert.deepEqual(secondResult, { success: true })
  assert.equal(controller.getSnapshot().isPasswordRecovery, false)
  assert.equal(controller.getSnapshot().passwordRecoveryResult.success, true)
})
