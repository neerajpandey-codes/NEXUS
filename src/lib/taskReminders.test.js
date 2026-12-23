import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  formatDueRelative,
  getDueWithin24Hours,
  getNotifiedStorageKey,
  getReminderTasks,
  getTasksToNotify,
  markRemindersNotified,
  normalizeReminderLeadMinutes,
  readNotifiedReminderKeys,
  reminderNotificationKey,
  reminderUrgency,
} from './taskReminders.js'

const NOW = new Date('2026-12-23T12:00:00Z')
const task = (id, dueAt, status = 'pending') => ({ id, title: id, dueAt, status, timezone: 'UTC' })

test('reminder window includes overdue and lead-time tasks, excludes completed and far tasks', () => {
  const tasks = [
    task('far', '2026-12-25T12:00:00Z'),
    task('soon', '2026-12-23T12:30:00Z'),
    task('overdue', '2026-12-23T11:00:00Z'),
    task('done', '2026-12-23T12:10:00Z', 'completed'),
    task('unscheduled', null),
    task('edge', '2026-12-23T13:00:00Z'),
  ]
  assert.deepEqual(
    getReminderTasks(tasks, { now: NOW, leadMinutes: 60 }).map((item) => item.id),
    ['overdue', 'soon', 'edge'],
  )
  assert.deepEqual(
    getReminderTasks(tasks, { now: NOW, leadMinutes: 15 }).map((item) => item.id),
    ['overdue'],
  )
  assert.equal(getReminderTasks(tasks, { now: NOW, leadMinutes: 1440 }).length, 3)
  assert.equal(normalizeReminderLeadMinutes(999), 60)
})

test('due within 24 hours excludes overdue and beyond-horizon tasks', () => {
  const tasks = [
    task('overdue', '2026-12-23T11:00:00Z'),
    task('today', '2026-12-23T18:00:00Z'),
    task('tomorrow-edge', '2026-12-24T12:00:00Z'),
    task('later', '2026-12-24T12:01:00Z'),
  ]
  assert.deepEqual(
    getDueWithin24Hours(tasks, { now: NOW }).map((item) => item.id),
    ['today', 'tomorrow-edge'],
  )
})

test('urgency and relative labels distinguish overdue from due soon', () => {
  assert.equal(reminderUrgency(task('a', '2026-12-23T11:00:00Z'), NOW), 'overdue')
  assert.equal(reminderUrgency(task('b', '2026-12-23T12:30:00Z'), NOW), 'due-soon')
  assert.match(formatDueRelative(task('a', '2026-12-23T11:00:00Z'), NOW), /Overdue/)
  assert.equal(formatDueRelative(task('b', '2026-12-23T12:30:00Z'), NOW), 'Due in 30m')
})

test('notification dedupe is per task, due time, lead, and account', () => {
  const soon = task('soon', '2026-12-23T12:30:00Z')
  const notified = new Set([reminderNotificationKey(soon, 60)])
  assert.deepEqual(getTasksToNotify([soon], { now: NOW, leadMinutes: 60, notifiedKeys: notified }), [])
  // A different lead window is a different reminder.
  assert.equal(getTasksToNotify([soon], { now: NOW, leadMinutes: 1440, notifiedKeys: notified }).length, 1)

  const values = new Map()
  const storage = { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) }
  const userA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const userB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  assert.notEqual(getNotifiedStorageKey(userA), getNotifiedStorageKey(userB))
  assert.equal(getNotifiedStorageKey('not-a-uuid'), null)
  markRemindersNotified(userA, [reminderNotificationKey(soon, 60)], storage)
  assert.equal(readNotifiedReminderKeys(userA, storage).has(reminderNotificationKey(soon, 60)), true)
  assert.equal(readNotifiedReminderKeys(userB, storage).size, 0)
})
