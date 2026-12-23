import assert from 'node:assert/strict'
import { test } from 'node:test'
import { groupTasksByDueDate, notifyUserTasksUpdated, USER_TASKS_UPDATED_EVENT, validateMemoryText, validateTaskDraft } from './personalWorkspace.js'

test('tasks are grouped using real due dates and completion state', () => {
  const now = new Date('2030-04-05T12:00:00Z')
  const tasks = [
    { id: '1', status: 'pending', dueAt: '2030-04-04T12:00:00Z', timezone: 'UTC', createdAt: '', updatedAt: '' },
    { id: '2', status: 'pending', dueAt: '2030-04-05T15:00:00Z', timezone: 'UTC', createdAt: '', updatedAt: '' },
    { id: '3', status: 'pending', dueAt: '2030-04-06T09:00:00Z', timezone: 'UTC', createdAt: '', updatedAt: '' },
    { id: '4', status: 'pending', dueAt: null, createdAt: '2030-04-05T00:00:00Z', updatedAt: '' },
    { id: '5', status: 'completed', dueAt: '2030-04-01T00:00:00Z', createdAt: '', updatedAt: '2030-04-05T10:00:00Z' },
  ]
  const groups = groupTasksByDueDate(tasks, now)
  assert.deepEqual(groups.overdue.map(({ id }) => id), ['1'])
  assert.deepEqual(groups.today.map(({ id }) => id), ['2'])
  assert.deepEqual(groups.upcoming.map(({ id }) => id), ['3'])
  assert.deepEqual(groups.unscheduled.map(({ id }) => id), ['4'])
  assert.deepEqual(groups.completed.map(({ id }) => id), ['5'])
})

test('task and explicitly approved memory input is bounded and validated', () => {
  assert.equal(validateTaskDraft({ title: '  Review plan  ', description: ' Notes ' }).value.title, 'Review plan')
  assert.equal(validateTaskDraft({ title: ' ' }).valid, false)
  assert.equal(validateTaskDraft({ title: 'Valid', description: 'x'.repeat(2_001) }).valid, false)
  assert.deepEqual(validateMemoryText('  Keep this preference  '), { valid: true, value: 'Keep this preference' })
  assert.equal(validateMemoryText(' ').valid, false)
  assert.equal(validateMemoryText('x'.repeat(501)).valid, false)
})

test('task updates are announced only with a valid owner UUID', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const events = []
  globalThis.window = { dispatchEvent: (event) => events.push(event) }
  try {
    notifyUserTasksUpdated('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')
    notifyUserTasksUpdated('not-a-user')
  } finally {
    if (original) Object.defineProperty(globalThis, 'window', original)
    else delete globalThis.window
  }
  assert.equal(events.length, 1)
  assert.equal(events[0].type, USER_TASKS_UPDATED_EVENT)
  assert.equal(events[0].detail.userId, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')
})
