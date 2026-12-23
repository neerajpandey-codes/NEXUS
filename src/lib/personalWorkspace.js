const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
export const USER_TASKS_UPDATED_EVENT = 'nexus:user-tasks-updated'

export function notifyUserTasksUpdated(userId) {
  if (!isWorkspaceResourceId(userId) || typeof window === 'undefined' || typeof CustomEvent !== 'function') return
  window.dispatchEvent(new CustomEvent(USER_TASKS_UPDATED_EVENT, { detail: { userId } }))
}

export function browserTimeZone() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC' } catch { return 'UTC' }
}

function localDateKey(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(date)
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]))
  return `${values.year}-${values.month}-${values.day}`
}

export function groupTasksByDueDate(tasks, now = new Date()) {
  const groups = { overdue: [], today: [], upcoming: [], unscheduled: [], completed: [] }
  const today = localDateKey(now, browserTimeZone())
  for (const task of Array.isArray(tasks) ? tasks : []) {
    if (task.status === 'completed') {
      groups.completed.push(task)
      continue
    }
    if (!task.dueAt) {
      groups.unscheduled.push(task)
      continue
    }
    let dueDay
    try { dueDay = localDateKey(new Date(task.dueAt), task.timezone || browserTimeZone()) } catch { dueDay = null }
    if (!dueDay) groups.unscheduled.push(task)
    else if (dueDay < today) groups.overdue.push(task)
    else if (dueDay === today) groups.today.push(task)
    else groups.upcoming.push(task)
  }
  const byDate = (left, right) => (left.dueAt ? Date.parse(left.dueAt) : Infinity) - (right.dueAt ? Date.parse(right.dueAt) : Infinity)
  groups.overdue.sort(byDate)
  groups.today.sort(byDate)
  groups.upcoming.sort(byDate)
  groups.unscheduled.sort((left, right) => left.createdAt.localeCompare(right.createdAt))
  groups.completed.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
  return groups
}

export function validateTaskDraft({ title, description = '', dueAt = '' } = {}) {
  if (typeof title !== 'string' || !title.trim()) return { valid: false, error: 'Add a task title.' }
  if (title.trim().length > 160) return { valid: false, error: 'Task titles are limited to 160 characters.' }
  if (typeof description !== 'string' || description.length > 2_000) return { valid: false, error: 'Task notes are limited to 2,000 characters.' }
  if (dueAt && !Number.isFinite(new Date(dueAt).getTime())) return { valid: false, error: 'Choose a valid due date and time.' }
  return { valid: true, value: { title: title.trim(), description: description.trim(), dueAt } }
}

export function validateMemoryText(content) {
  if (typeof content !== 'string' || !content.trim()) return { valid: false, error: 'Add information you want NEXUS to remember.' }
  if (content.trim().length > 500) return { valid: false, error: 'Saved information is limited to 500 characters.' }
  return { valid: true, value: content.trim() }
}

export function isWorkspaceResourceId(value) {
  return typeof value === 'string' && UUID_PATTERN.test(value)
}

export function toLocalDateTimeInput(isoDate) {
  if (typeof isoDate !== 'string' || !Number.isFinite(Date.parse(isoDate))) return ''
  const date = new Date(isoDate)
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: browserTimeZone(), year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date)
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]))
  return `${values.year}-${values.month}-${values.day}T${values.hour}:${values.minute}`
}
