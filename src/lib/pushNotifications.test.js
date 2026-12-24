import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  PUSH_HONEST_LIMITS_COPY,
  describeLastDelivery,
  describePushState,
  disablePushNotifications,
  enablePushNotifications,
  getPushSupport,
  readPushState,
  serializePushSubscription,
  syncReminderPreferences,
  urlBase64ToUint8Array,
} from './pushNotifications.js'
import {
  deletePushSubscription,
  fetchPushStatus,
  fetchReminderPreferences,
  savePushSubscription,
  saveReminderPreferences,
  sendTestPushNotification,
} from './api.js'

const VAPID_PUBLIC_KEY = 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U'

function fakeEnv({ permission = 'default', subscription = null } = {}) {
  const calls = { register: [], subscribe: [], requestPermission: 0, getRegistration: 0 }
  const registration = {
    pushManager: {
      getSubscription: async () => subscription,
      subscribe: async (options) => {
        calls.subscribe.push(options)
        return subscription ?? fakeSubscription()
      },
    },
  }
  const env = {
    navigator: {
      userAgent: 'test-agent',
      serviceWorker: {
        register: async (url, options) => { calls.register.push([url, options]); return registration },
        getRegistration: async () => { calls.getRegistration += 1; return registration },
        ready: Promise.resolve(registration),
      },
    },
    Notification: {
      permission,
      requestPermission: async () => { calls.requestPermission += 1; return 'granted' },
    },
    PushManager: function PushManager() {},
    isSecureContext: true,
  }
  return { env, calls, registration }
}

function fakeSubscription(endpoint = 'https://push.example.com/sub/1') {
  return {
    endpoint,
    unsubscribe: async () => true,
    toJSON: () => ({ endpoint, keys: { p256dh: 'p256dh-key', auth: 'auth-key' } }),
  }
}

test('urlBase64ToUint8Array decodes a VAPID public key to 65 bytes', () => {
  const bytes = urlBase64ToUint8Array(VAPID_PUBLIC_KEY)
  assert.equal(bytes.length, 65)
  assert.equal(bytes[0], 0x04)
  assert.throws(() => urlBase64ToUint8Array(''), /invalid push public key/)
  assert.throws(() => urlBase64ToUint8Array('!!!not-base64!!!'), /invalid push public key/)
})

test('push support detection covers missing APIs and insecure context', () => {
  const { env } = fakeEnv()
  assert.deepEqual(getPushSupport(env), { supported: true, reason: null })
  assert.equal(getPushSupport({ ...env, navigator: {} }).reason, 'no-service-worker')
  assert.equal(getPushSupport({ ...env, PushManager: null }).reason, 'no-push-manager')
  assert.equal(getPushSupport({ ...env, Notification: null }).reason, 'no-notification')
  assert.equal(getPushSupport({ ...env, isSecureContext: false }).reason, 'insecure-context')
})

test('serializePushSubscription keeps endpoint and keys only', () => {
  assert.deepEqual(serializePushSubscription(fakeSubscription()), {
    endpoint: 'https://push.example.com/sub/1',
    keys: { p256dh: 'p256dh-key', auth: 'auth-key' },
  })
  assert.throws(() => serializePushSubscription({ endpoint: 'x' }), /invalid push subscription/)
})

test('enable flow registers SW only on explicit action and saves subscription', async () => {
  const { env, calls } = fakeEnv()
  const saved = []
  const result = await enablePushNotifications({
    env,
    api: {
      fetchPushStatus: async () => ({ configured: true, publicKey: VAPID_PUBLIC_KEY, subscriptionCount: 0 }),
      savePushSubscription: async (sub, options) => { saved.push([sub, options]) },
    },
  })
  assert.equal(result.subscribed, true)
  assert.deepEqual(calls.register, [['/sw.js', { scope: '/' }]])
  assert.equal(calls.subscribe.length, 1)
  assert.equal(calls.subscribe[0].userVisibleOnly, true)
  assert.equal(calls.subscribe[0].applicationServerKey.length, 65)
  assert.equal(saved[0][0].endpoint, 'https://push.example.com/sub/1')
  assert.equal(saved[0][1].userAgent, 'test-agent')
})

test('enable flow refuses before prompting when server push is not configured', async () => {
  const { env, calls } = fakeEnv()
  await assert.rejects(
    enablePushNotifications({
      env,
      api: {
        fetchPushStatus: async () => ({ configured: false, publicKey: null, subscriptionCount: 0 }),
        savePushSubscription: async () => { throw new Error('must not save') },
      },
    }),
    /not configured on the server/,
  )
  assert.equal(calls.requestPermission, 0)
  assert.equal(calls.register.length, 0)
})

test('enable flow reports denied permission without subscribing', async () => {
  const { env, calls } = fakeEnv()
  env.Notification.requestPermission = async () => 'denied'
  const result = await enablePushNotifications({
    env,
    api: {
      fetchPushStatus: async () => ({ configured: true, publicKey: VAPID_PUBLIC_KEY, subscriptionCount: 0 }),
      savePushSubscription: async () => { throw new Error('must not save') },
    },
  })
  assert.deepEqual(
    { permission: result.permission, subscribed: result.subscribed },
    { permission: 'denied', subscribed: false },
  )
  assert.equal(calls.register.length, 0)
})

test('readPushState never registers or prompts', async () => {
  const { env, calls } = fakeEnv({ permission: 'granted', subscription: fakeSubscription() })
  const state = await readPushState({
    env,
    api: {
      fetchPushStatus: async () => ({
        configured: true, publicKey: VAPID_PUBLIC_KEY, subscriptionCount: 1,
        lastDeliveryStatus: 'sent', lastDeliveryAt: '2026-12-24T10:00:00Z', lastDeliveryError: null,
      }),
    },
  })
  assert.equal(state.subscribed, true)
  assert.equal(calls.register.length, 0)
  assert.equal(calls.requestPermission, 0)
})

test('disable flow deletes server subscription then unsubscribes locally', async () => {
  const order = []
  const subscription = {
    ...fakeSubscription(),
    unsubscribe: async () => { order.push('local'); return true },
  }
  const { env } = fakeEnv({ permission: 'granted', subscription })
  const result = await disablePushNotifications({
    env,
    api: { deletePushSubscription: async (endpoint) => { order.push(`server:${endpoint}`) } },
  })
  assert.deepEqual(result, { subscribed: false })
  assert.deepEqual(order, ['server:https://push.example.com/sub/1', 'local'])
})

test('describePushState covers every Settings state honestly', () => {
  const base = {
    support: { supported: true }, permission: 'default',
    status: { configured: true }, subscribed: false,
  }
  assert.equal(describePushState(null).kind, 'loading')
  assert.equal(describePushState({ ...base, support: { supported: false } }).kind, 'unsupported')
  assert.match(describePushState({ ...base, status: { configured: false } }).label, /not configured on the server/)
  assert.equal(describePushState({ ...base, permission: 'denied' }).kind, 'denied')
  assert.equal(describePushState({ ...base, permission: 'granted', subscribed: true }).kind, 'enabled')
  assert.equal(describePushState(base).kind, 'disabled')
  assert.match(PUSH_HONEST_LIMITS_COPY, /not guaranteed/)
  assert.match(PUSH_HONEST_LIMITS_COPY, /free-tier/)
})

test('describeLastDelivery reports sent, failed, missed, and none', () => {
  assert.match(describeLastDelivery(null), /No reminder delivery/)
  assert.match(describeLastDelivery({ lastDeliveryStatus: 'sent', lastDeliveryAt: '2026-12-24T10:00:00Z' }), /Last reminder sent/)
  assert.match(describeLastDelivery({ lastDeliveryStatus: 'failed', lastDeliveryError: 'push_service_error', lastDeliveryAt: '2026-12-24T10:00:00Z' }), /failed \(push_service_error\)/)
  assert.match(describeLastDelivery({ lastDeliveryStatus: 'missed', lastDeliveryError: 'grace_window_passed', lastDeliveryAt: '2026-12-24T10:00:00Z' }), /missed \(grace_window_passed\)/)
})

test('preference sync: server wins after first sync', async () => {
  const result = await syncReminderPreferences({
    local: { enabled: true, leadMinutes: 60 },
    api: {
      fetchReminderPreferences: async () => ({
        enabled: false, leadMinutes: 15, timezone: 'Asia/Kolkata', synced: true,
      }),
      saveReminderPreferences: async () => { throw new Error('must not save') },
    },
  })
  assert.deepEqual(result, { enabled: false, leadMinutes: 15, source: 'server', changed: true })
})

test('preference sync: local values uploaded once before first sync', async () => {
  const saved = []
  const result = await syncReminderPreferences({
    local: { enabled: true, leadMinutes: 1440 },
    timezone: 'Asia/Kolkata',
    api: {
      fetchReminderPreferences: async () => ({
        enabled: true, leadMinutes: 60, timezone: 'UTC', synced: false,
      }),
      saveReminderPreferences: async (prefs) => {
        saved.push(prefs)
        return { ...prefs, synced: true }
      },
    },
  })
  assert.deepEqual(saved, [{ enabled: true, leadMinutes: 1440, timezone: 'Asia/Kolkata' }])
  assert.equal(result.source, 'local-uploaded')
  assert.equal(result.changed, false)
})

// --- api.js request shapes (mocked transport) ---

function recordingRequest(responseBody, status = 200) {
  const calls = []
  const request = async (url, init) => {
    calls.push([url, init])
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => responseBody,
    }
  }
  return { request, calls }
}

test('api reminder preference + push calls hit the right endpoints', async () => {
  const prefs = recordingRequest({
    reminders_enabled: true, lead_minutes: 15, timezone: 'Asia/Kolkata', synced: true,
  })
  assert.deepEqual(await fetchReminderPreferences({ request: prefs.request }), {
    enabled: true, leadMinutes: 15, timezone: 'Asia/Kolkata', synced: true,
  })
  assert.match(prefs.calls[0][0], /\/api\/reminders\/preferences$/)

  const saved = recordingRequest({
    reminders_enabled: false, lead_minutes: 60, timezone: 'UTC', synced: true,
  })
  await saveReminderPreferences(
    { enabled: false, leadMinutes: 60, timezone: 'UTC' },
    { request: saved.request },
  )
  assert.equal(saved.calls[0][1].method, 'PUT')
  assert.deepEqual(JSON.parse(saved.calls[0][1].body), {
    reminders_enabled: false, lead_minutes: 60, timezone: 'UTC',
  })

  const status = recordingRequest({
    configured: false, public_key: null, subscription_count: 0,
    last_delivery_status: null, last_delivery_at: null, last_delivery_error: null,
  })
  assert.equal((await fetchPushStatus({ request: status.request })).configured, false)

  const sub = recordingRequest({ subscribed: true, subscription_count: 1 }, 201)
  await savePushSubscription(
    { endpoint: 'https://push.example.com/sub/1', keys: { p256dh: 'a', auth: 'b' } },
    { request: sub.request, userAgent: 'ua' },
  )
  assert.match(sub.calls[0][0], /\/api\/push\/subscriptions$/)
  assert.equal(JSON.parse(sub.calls[0][1].body).user_agent, 'ua')

  const del = recordingRequest(null, 204)
  await deletePushSubscription('https://push.example.com/sub/1', { request: del.request })
  assert.equal(del.calls[0][1].method, 'DELETE')

  const testPush = recordingRequest({ sent: 1, failed: 0, removed: 0, subscription_count: 1 })
  assert.deepEqual(await sendTestPushNotification({ request: testPush.request }), {
    sent: 1, failed: 0, removed: 0, subscriptionCount: 1,
  })
})

test('api test push surfaces the honest 409 explanation', async () => {
  const conflict = recordingRequest(
    { detail: 'Push notifications are not configured on the server yet (VAPID keys missing).' },
    409,
  )
  await assert.rejects(
    sendTestPushNotification({ request: conflict.request }),
    /not configured on the server/,
  )
})
