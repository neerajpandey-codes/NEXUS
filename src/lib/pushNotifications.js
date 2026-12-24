// Phase 4B Web Push client logic.
//
// The service worker is registered ONLY from enablePushNotifications(),
// which Settings calls from an explicit button click — never on page
// load. Reading current state uses getRegistration(), which does not
// register anything. Delivery is best-effort by design: a sleeping
// free-tier server or reset staging storage can delay or lose a push,
// and the UI copy says so instead of promising closed-app delivery.

import {
  deletePushSubscription,
  fetchPushStatus,
  fetchReminderPreferences,
  savePushSubscription,
  saveReminderPreferences,
} from './api.js'

export const PUSH_HONEST_LIMITS_COPY = 'Push can notify you after closing the tab, but delivery is not guaranteed: '
  + 'if the server is asleep (free-tier staging) or its storage resets, a reminder may arrive late '
  + 'when it wakes, or be lost. The in-app bell stays the reliable list while NEXUS is open.'

export function urlBase64ToUint8Array(base64String) {
  if (typeof base64String !== 'string' || !base64String) {
    throw new Error('The server returned an invalid push public key.')
  }
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4)
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/')
  let raw
  try {
    raw = atob(base64)
  } catch {
    throw new Error('The server returned an invalid push public key.')
  }
  const output = new Uint8Array(raw.length)
  for (let index = 0; index < raw.length; index += 1) output[index] = raw.charCodeAt(index)
  return output
}

function defaultEnv() {
  return {
    navigator: typeof navigator === 'undefined' ? null : navigator,
    Notification: typeof Notification === 'undefined' ? null : Notification,
    PushManager: typeof PushManager === 'undefined' ? null : PushManager,
    isSecureContext: typeof window === 'undefined' ? false : window.isSecureContext,
  }
}

export function getPushSupport(env = defaultEnv()) {
  if (!env?.navigator?.serviceWorker) return { supported: false, reason: 'no-service-worker' }
  if (!env.PushManager) return { supported: false, reason: 'no-push-manager' }
  if (!env.Notification) return { supported: false, reason: 'no-notification' }
  if (env.isSecureContext === false) return { supported: false, reason: 'insecure-context' }
  return { supported: true, reason: null }
}

export function getNotificationPermission(env = defaultEnv()) {
  if (!env?.Notification) return 'unsupported'
  return env.Notification.permission
}

export function serializePushSubscription(subscription) {
  const json = typeof subscription?.toJSON === 'function' ? subscription.toJSON() : subscription
  if (!json || typeof json.endpoint !== 'string'
    || typeof json.keys?.p256dh !== 'string' || typeof json.keys?.auth !== 'string') {
    throw new Error('The browser returned an invalid push subscription.')
  }
  return {
    endpoint: json.endpoint,
    keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
  }
}

// Read-only state for Settings: never registers the service worker and
// never prompts for permission.
export async function readPushState({
  env = defaultEnv(),
  api = { fetchPushStatus },
} = {}) {
  const support = getPushSupport(env)
  const permission = getNotificationPermission(env)
  const status = await api.fetchPushStatus()
  let subscribed = false
  let endpoint = null
  if (support.supported) {
    try {
      const registration = await env.navigator.serviceWorker.getRegistration()
      const subscription = registration
        ? await registration.pushManager.getSubscription()
        : null
      subscribed = Boolean(subscription)
      endpoint = subscription?.endpoint ?? null
    } catch {
      subscribed = false
    }
  }
  return { support, permission, status, subscribed, endpoint }
}

// Explicit user action only. Order matters: confirm the server can push
// before prompting, so a denied prompt is never wasted on a server that
// could not deliver anyway.
export async function enablePushNotifications({
  env = defaultEnv(),
  api = { fetchPushStatus, savePushSubscription },
} = {}) {
  const support = getPushSupport(env)
  if (!support.supported) {
    throw new Error('Push notifications are not supported in this browser.')
  }
  const status = await api.fetchPushStatus()
  if (!status.configured || !status.publicKey) {
    throw new Error('Push notifications are not configured on the server yet (VAPID keys missing).')
  }
  const permission = await env.Notification.requestPermission()
  if (permission !== 'granted') {
    return { permission, subscribed: false, endpoint: null, status }
  }
  const registration = await env.navigator.serviceWorker.register('/sw.js', { scope: '/' })
  await env.navigator.serviceWorker.ready
  let subscription = await registration.pushManager.getSubscription()
  if (!subscription) {
    subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(status.publicKey),
    })
  }
  const serialized = serializePushSubscription(subscription)
  await api.savePushSubscription(serialized, {
    userAgent: env.navigator.userAgent ?? '',
  })
  return { permission, subscribed: true, endpoint: serialized.endpoint, status }
}

export async function disablePushNotifications({
  env = defaultEnv(),
  api = { deletePushSubscription },
} = {}) {
  const support = getPushSupport(env)
  if (!support.supported) return { subscribed: false }
  const registration = await env.navigator.serviceWorker.getRegistration()
  const subscription = registration
    ? await registration.pushManager.getSubscription()
    : null
  if (subscription) {
    // Remove the server copy first so the scheduler stops targeting this
    // device even if local unsubscribe then fails.
    await api.deletePushSubscription(subscription.endpoint)
    await subscription.unsubscribe()
  }
  return { subscribed: false }
}

// Pure UI state -> copy mapping, so Settings wording is unit-testable.
export function describePushState(state) {
  if (!state) return { kind: 'loading', label: 'Checking push notification status…' }
  const { support, permission, status, subscribed } = state
  if (!support?.supported) {
    return {
      kind: 'unsupported',
      label: 'Push notifications are not supported in this browser. The in-app bell still works while NEXUS is open.',
    }
  }
  if (!status?.configured) {
    return {
      kind: 'not-configured',
      label: 'Push is not configured on the server yet, so closed-tab notifications cannot work. The in-app bell still works while NEXUS is open.',
    }
  }
  if (permission === 'denied') {
    return {
      kind: 'denied',
      label: 'Notifications are blocked in this browser. Allow them in the browser site settings to enable push; the in-app bell still works.',
    }
  }
  if (subscribed && permission === 'granted') {
    return { kind: 'enabled', label: 'Push notifications are enabled on this device.' }
  }
  return {
    kind: 'disabled',
    label: 'Enable push to get task reminders after closing the tab.',
  }
}

export function describeLastDelivery(status) {
  if (!status?.lastDeliveryStatus) return 'No reminder delivery recorded yet.'
  const when = status.lastDeliveryAt
    ? new Date(status.lastDeliveryAt).toLocaleString()
    : 'unknown time'
  if (status.lastDeliveryStatus === 'sent') return `Last reminder sent ${when}.`
  if (status.lastDeliveryStatus === 'missed') {
    return `Last reminder missed (${status.lastDeliveryError || 'not delivered'}) at ${when}.`
  }
  return `Last reminder delivery failed (${status.lastDeliveryError || 'unknown error'}) at ${when}.`
}

export function browserTimezone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

// Preference sync between account-scoped localStorage (Phase 4A) and the
// server (Phase 4B scheduler). Server wins after first sync; before that,
// the local values are uploaded once so existing choices carry over.
export async function syncReminderPreferences({
  local,
  timezone = browserTimezone(),
  api = { fetchReminderPreferences, saveReminderPreferences },
} = {}) {
  const server = await api.fetchReminderPreferences()
  if (server.synced) {
    return {
      enabled: server.enabled,
      leadMinutes: server.leadMinutes,
      source: 'server',
      changed: server.enabled !== local?.enabled || server.leadMinutes !== local?.leadMinutes,
    }
  }
  const saved = await api.saveReminderPreferences({
    enabled: local?.enabled !== false,
    leadMinutes: [15, 60, 1440].includes(local?.leadMinutes) ? local.leadMinutes : 60,
    timezone,
  })
  return {
    enabled: saved.enabled,
    leadMinutes: saved.leadMinutes,
    source: 'local-uploaded',
    changed: false,
  }
}
