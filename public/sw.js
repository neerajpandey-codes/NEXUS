/* NEXUS service worker (Phase 4B Web Push).
 *
 * Registered only from an explicit Settings action (see
 * src/lib/pushNotifications.js) — never on page load. Its only jobs are
 * showing push notifications and deep-linking notification clicks to
 * My Tasks. It does not cache app assets, so it can never serve a stale
 * build.
 */

self.addEventListener('install', () => {
  self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim())
})

self.addEventListener('push', (event) => {
  let payload = {}
  try {
    payload = event.data ? event.data.json() : {}
  } catch {
    payload = { title: 'NEXUS reminder', body: event.data ? event.data.text() : '' }
  }
  const title = typeof payload.title === 'string' && payload.title
    ? payload.title
    : 'NEXUS reminder'
  const options = {
    body: typeof payload.body === 'string' ? payload.body : '',
    // Same dedupe key/tag as the Phase 4A in-tab notification, so the
    // browser collapses repeats for one reminder window.
    tag: typeof payload.tag === 'string' && payload.tag ? payload.tag : 'nexus-reminder',
    renotify: false,
    data: {
      url: typeof payload.url === 'string' && payload.url.startsWith('/')
        ? payload.url
        : '/?page=tasks',
      dedupeKey: typeof payload.dedupeKey === 'string' ? payload.dedupeKey : null,
    },
  }
  event.waitUntil((async () => {
    await self.registration.showNotification(title, options)
    // Tell open tabs this window already notified, so the Phase 4A
    // in-tab path marks the shared dedupe key and stays quiet.
    if (options.data.dedupeKey) {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      for (const client of windows) {
        client.postMessage({ type: 'nexus-reminder-notified', dedupeKey: options.data.dedupeKey })
      }
    }
  })())
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const targetUrl = event.notification.data?.url || '/?page=tasks'
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    for (const client of windows) {
      if ('focus' in client) {
        client.postMessage({ type: 'nexus-navigate', page: 'My Tasks' })
        return client.focus()
      }
    }
    return self.clients.openWindow(targetUrl)
  })())
})

self.addEventListener('pushsubscriptionchange', (event) => {
  // The push service rotated the subscription. Re-subscribe locally with
  // the same options; the new endpoint is synced to the server (with the
  // user's auth) next time Settings checks push state, because this
  // worker deliberately holds no credentials.
  const options = event.oldSubscription?.options
  if (!options) return
  event.waitUntil(self.registration.pushManager.subscribe(options).catch(() => {}))
})
