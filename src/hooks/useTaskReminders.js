import { useEffect, useRef, useState } from 'react'
import { fetchUserTasks } from '../lib/api.js'
import { USER_TASKS_UPDATED_EVENT } from '../lib/personalWorkspace.js'
import { readSettingsPreferences, writeSettingsPreferences } from '../lib/settingsStorage.js'
import { syncReminderPreferences } from '../lib/pushNotifications.js'
import {
  formatDueRelative,
  getReminderTasks,
  getTasksToNotify,
  markRemindersNotified,
  readNotifiedReminderKeys,
  reminderNotificationKey,
} from '../lib/taskReminders.js'

const POLL_INTERVAL_MS = 60_000

function fireBrowserNotifications(userId, tasks, leadMinutes) {
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted' || !tasks.length) return
  const notifiedKeys = []
  for (const task of tasks) {
    try {
      const notification = new Notification(`NEXUS reminder: ${task.title}`, {
        body: `${formatDueRelative(task)}. Open My Tasks to review.`,
        tag: reminderNotificationKey(task, leadMinutes),
      })
      notification.onclick = () => { window.focus(); notification.close() }
      notifiedKeys.push(reminderNotificationKey(task, leadMinutes))
    } catch {
      // Notification construction can throw on some platforms; the bell
      // list remains the in-app source of truth.
    }
  }
  if (notifiedKeys.length) markRemindersNotified(userId, notifiedKeys)
}

// Fetches the authenticated user's tasks, derives the reminder list from
// the saved preference, and raises browser notifications while the tab is
// open. Refreshes on task changes and once a minute.
export default function useTaskReminders({ userId, isAuthenticated, authLoading }) {
  const [state, setState] = useState({ userId: null, reminders: [], enabled: true, leadMinutes: 60 })
  const currentUserId = useRef(userId)
  currentUserId.current = userId
  const syncedUserId = useRef(null)

  // Phase 4B: sync reminder preferences with the server scheduler once
  // per account per session. Server value wins after first sync; before
  // that the local Phase 4A choices are uploaded. Best-effort: the bell
  // keeps working from local settings if this fails.
  useEffect(() => {
    if (authLoading || !isAuthenticated || !userId || syncedUserId.current === userId) {
      return undefined
    }
    syncedUserId.current = userId
    let cancelled = false
    const local = readSettingsPreferences(userId)
    syncReminderPreferences({ local: local.reminders }).then((result) => {
      if (cancelled || currentUserId.current !== userId || !result.changed) return
      const current = readSettingsPreferences(userId)
      writeSettingsPreferences(userId, {
        ...current,
        reminders: { enabled: result.enabled, leadMinutes: result.leadMinutes },
      })
    }).catch(() => { /* bell remains local-settings driven */ })
    return () => { cancelled = true }
  }, [authLoading, isAuthenticated, userId])

  // Phase 4B dedupe: when the service worker shows a push notification,
  // it posts the shared dedupe key so the in-tab path marks that window
  // notified and does not double-notify.
  useEffect(() => {
    if (!isAuthenticated || !userId || typeof navigator === 'undefined'
      || !navigator.serviceWorker) return undefined
    const onMessage = (event) => {
      if (event.data?.type === 'nexus-reminder-notified'
        && typeof event.data.dedupeKey === 'string') {
        markRemindersNotified(userId, [event.data.dedupeKey])
      }
    }
    navigator.serviceWorker.addEventListener('message', onMessage)
    return () => navigator.serviceWorker.removeEventListener('message', onMessage)
  }, [isAuthenticated, userId])

  useEffect(() => {
    if (authLoading || !isAuthenticated || !userId) {
      setState({ userId: null, reminders: [], enabled: true, leadMinutes: 60 })
      return undefined
    }
    let cancelled = false
    const refresh = async () => {
      const preferences = readSettingsPreferences(userId)
      const { enabled, leadMinutes } = preferences.reminders
      if (!enabled) {
        if (!cancelled && currentUserId.current === userId) {
          setState({ userId, reminders: [], enabled, leadMinutes })
        }
        return
      }
      try {
        const tasks = await fetchUserTasks()
        if (cancelled || currentUserId.current !== userId) return
        const now = new Date()
        setState({ userId, reminders: getReminderTasks(tasks, { now, leadMinutes }), enabled, leadMinutes })
        fireBrowserNotifications(
          userId,
          getTasksToNotify(tasks, { now, leadMinutes, notifiedKeys: readNotifiedReminderKeys(userId) }),
          leadMinutes,
        )
      } catch {
        // Reminders are best-effort; task pages surface load errors themselves.
      }
    }
    refresh()
    const interval = window.setInterval(refresh, POLL_INTERVAL_MS)
    const onTasksUpdated = (event) => { if (event.detail?.userId === userId) refresh() }
    const onFocus = () => refresh()
    window.addEventListener(USER_TASKS_UPDATED_EVENT, onTasksUpdated)
    window.addEventListener('focus', onFocus)
    return () => {
      cancelled = true
      window.clearInterval(interval)
      window.removeEventListener(USER_TASKS_UPDATED_EVENT, onTasksUpdated)
      window.removeEventListener('focus', onFocus)
    }
  }, [authLoading, isAuthenticated, userId])

  return state.userId === userId ? state : { userId, reminders: [], enabled: true, leadMinutes: 60 }
}
