// In-app task reminder logic (Phase 4A). Pure helpers so the window,
// dedupe, and labelling rules are unit-testable without a browser.
// Browser notifications only fire while the NEXUS tab is open; there is
// no push/scheduler service behind this.

export const REMINDER_LEAD_OPTIONS = [
  { minutes: 15, label: '15 minutes before' },
  { minutes: 60, label: '1 hour before' },
  { minutes: 1440, label: '1 day before' },
]
export const DEFAULT_REMINDER_LEAD_MINUTES = 60
const LEAD_VALUES = new Set(REMINDER_LEAD_OPTIONS.map((option) => option.minutes))
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const REMINDER_NOTIFIED_PREFIX = 'nexus-reminders-notified'
const MAX_NOTIFIED_KEYS = 200

export function normalizeReminderLeadMinutes(value) {
  return LEAD_VALUES.has(value) ? value : DEFAULT_REMINDER_LEAD_MINUTES
}

function dueTime(task) {
  if (!task || task.status === 'completed' || !task.dueAt) return null
  const time = Date.parse(task.dueAt)
  return Number.isFinite(time) ? time : null
}

function byDueTime(left, right) {
  return dueTime(left) - dueTime(right)
}

// Open tasks that are overdue or enter the reminder window within the
// configured lead time. Sorted soonest first.
export function getReminderTasks(tasks, { now = new Date(), leadMinutes = DEFAULT_REMINDER_LEAD_MINUTES } = {}) {
  const horizon = now.getTime() + normalizeReminderLeadMinutes(leadMinutes) * 60_000
  return (Array.isArray(tasks) ? tasks : [])
    .filter((task) => {
      const time = dueTime(task)
      return time !== null && time <= horizon
    })
    .sort(byDueTime)
}

// Open tasks due within the next 24 hours (excluding overdue), soonest first.
export function getDueWithin24Hours(tasks, { now = new Date() } = {}) {
  const start = now.getTime()
  const horizon = start + 24 * 60 * 60_000
  return (Array.isArray(tasks) ? tasks : [])
    .filter((task) => {
      const time = dueTime(task)
      return time !== null && time > start && time <= horizon
    })
    .sort(byDueTime)
}

export function reminderUrgency(task, now = new Date()) {
  const time = dueTime(task)
  if (time === null) return 'upcoming'
  return time <= now.getTime() ? 'overdue' : 'due-soon'
}

export function formatDueRelative(task, now = new Date()) {
  const time = dueTime(task)
  if (time === null) return 'No due date'
  const diffMinutes = Math.round((time - now.getTime()) / 60_000)
  if (diffMinutes < -1440) return `Overdue by ${Math.round(-diffMinutes / 1440)}d`
  if (diffMinutes < -60) return `Overdue by ${Math.round(-diffMinutes / 60)}h`
  if (diffMinutes < 0) return `Overdue by ${-diffMinutes}m`
  if (diffMinutes === 0) return 'Due now'
  if (diffMinutes < 60) return `Due in ${diffMinutes}m`
  if (diffMinutes < 1440) return `Due in ${Math.round(diffMinutes / 60)}h`
  return `Due in ${Math.round(diffMinutes / 1440)}d`
}

// One notification per task + due time + lead window. If the due time or
// lead changes, it is a new window and may notify again.
export function reminderNotificationKey(task, leadMinutes) {
  return `${task.id}:${task.dueAt}:${normalizeReminderLeadMinutes(leadMinutes)}`
}

export function getNotifiedStorageKey(userId) {
  if (typeof userId === 'string' && UUID_PATTERN.test(userId)) {
    return `${REMINDER_NOTIFIED_PREFIX}:user:${userId.toLowerCase()}`
  }
  if (userId !== null && userId !== undefined) return null
  return `${REMINDER_NOTIFIED_PREFIX}:local`
}

function browserStorage() {
  try { return globalThis.localStorage ?? null } catch { return null }
}

export function readNotifiedReminderKeys(userId, storage = browserStorage()) {
  const key = getNotifiedStorageKey(userId)
  if (!storage || !key) return new Set()
  try {
    const parsed = JSON.parse(storage.getItem(key) ?? '[]')
    return new Set(Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string') : [])
  } catch {
    return new Set()
  }
}

export function markRemindersNotified(userId, keys, storage = browserStorage()) {
  const storageKey = getNotifiedStorageKey(userId)
  if (!storage || !storageKey || !keys.length) return false
  try {
    const merged = [...readNotifiedReminderKeys(userId, storage), ...keys]
    storage.setItem(storageKey, JSON.stringify([...new Set(merged)].slice(-MAX_NOTIFIED_KEYS)))
    return true
  } catch {
    return false
  }
}

// Tasks that should raise a browser notification right now.
export function getTasksToNotify(tasks, { now = new Date(), leadMinutes, notifiedKeys = new Set() } = {}) {
  return getReminderTasks(tasks, { now, leadMinutes })
    .filter((task) => !notifiedKeys.has(reminderNotificationKey(task, leadMinutes)))
}
