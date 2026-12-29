import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cancelTaskProposal, confirmActionProposal, confirmStudyProposal, confirmTaskDeleteProposal, confirmTaskEditProposal, confirmTaskProposal } from './taskProposalFlow.js'

const proposal = {
  title: 'Practise DSA', description: '', dueAt: null, timezone: 'UTC',
  confirmationKey: '11111111-1111-4111-8111-111111111111', status: 'pending',
}

test('confirm sends one idempotent task request and announces the owner-scoped refresh after success', async () => {
  let resolveCreate
  const calls = []
  const updates = []
  const events = []
  const controllers = new Map()
  const createTask = (task, options) => {
    calls.push({ task, options })
    return new Promise((resolve) => { resolveCreate = resolve })
  }
  const options = {
    messageId: 'assistant-task', ownerUserId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', proposal,
    controllers, updateProposal: (value) => updates.push(value), createTask,
    notifyTasksUpdated: (userId) => events.push(userId),
  }
  const first = confirmTaskProposal(options)
  const second = await confirmTaskProposal(options)
  assert.equal(second, false)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].options.idempotencyKey, proposal.confirmationKey)
  assert.equal(updates[0].status, 'saving')
  resolveCreate({ id: 'created-task' })
  assert.equal(await first, true)
  assert.equal(updates.at(-1).status, 'saved')
  assert.deepEqual(events, ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'])
})

test('task save failures restore a retryable proposal and keep its idempotency key', async () => {
  const updates = []
  const controllers = new Map()
  const result = await confirmTaskProposal({
    messageId: 'assistant-task', ownerUserId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', proposal,
    controllers, updateProposal: (value) => updates.push(value),
    createTask: async (_task, options) => {
      assert.equal(options.idempotencyKey, proposal.confirmationKey)
      throw new Error('Task service temporarily unavailable.')
    },
    notifyTasksUpdated() { assert.fail('failed save must not refresh tasks') },
  })
  assert.equal(result, false)
  assert.equal(updates.at(-1).status, 'pending')
  assert.match(updates.at(-1).error, /temporarily unavailable/)
})

test('cancel discards a pending proposal without task creation', () => {
  const updates = []
  assert.equal(cancelTaskProposal(proposal, (value) => updates.push(value)), true)
  assert.equal(updates[0].status, 'cancelled')
  assert.equal(cancelTaskProposal({ ...proposal, status: 'saving' }, () => assert.fail('saving proposal must not cancel')), false)
})

test('task edit confirmation sends the expected version once and refreshes after persistence', async () => {
  let resolveUpdate
  const calls = []
  const updates = []
  const events = []
  const controllers = new Map()
  const editProposal = {
    taskId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', expectedUpdatedAt: '2030-04-01T00:00:00Z',
    updates: { dueAt: '2030-04-05T19:00:00Z', timezone: 'UTC' }, clearDue: false,
    confirmationKey: '11111111-1111-4111-8111-111111111111', status: 'pending',
  }
  const options = {
    messageId: 'assistant-task-edit', ownerUserId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    proposal: editProposal, controllers,
    updateProposal: (value) => updates.push(value),
    updateTask: (...args) => { calls.push(args); return new Promise((resolve) => { resolveUpdate = resolve }) },
    notifyTasksUpdated: (id) => events.push(id),
  }
  const first = confirmTaskEditProposal(options)
  assert.equal(await confirmTaskEditProposal(options), false)
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], editProposal.taskId)
  assert.deepEqual(calls[0][1], editProposal.updates)
  assert.equal(calls[0][2].expectedUpdatedAt, editProposal.expectedUpdatedAt)
  assert.equal(calls[0][2].idempotencyKey, editProposal.confirmationKey)
  assert.equal(updates[0].status, 'saving')
  resolveUpdate({ id: editProposal.taskId })
  assert.equal(await first, true)
  assert.equal(updates.at(-1).status, 'saved')
  assert.deepEqual(events, ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'])
})

test('task edit cancellation performs no update and API failure restores a retryable proposal', async () => {
  const proposalUpdates = []
  assert.equal(cancelTaskProposal(proposal, (value) => proposalUpdates.push(value)), true)
  assert.equal(proposalUpdates[0].status, 'cancelled')
  let updateCalls = 0
  const updates = []
  const editProposal = {
    taskId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', expectedUpdatedAt: '2030-04-01T00:00:00Z',
    updates: { title: 'New title' }, clearDue: false, confirmationKey: '11111111-1111-4111-8111-111111111111', status: 'pending',
  }
  const result = await confirmTaskEditProposal({
    messageId: 'assistant-edit-error', ownerUserId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    proposal: editProposal, controllers: new Map(), updateProposal: (value) => updates.push(value),
    updateTask: async () => { updateCalls += 1; throw new Error('Task changed since the proposal was made.') },
    notifyTasksUpdated() { assert.fail('failed edit must not refresh tasks') },
  })
  assert.equal(result, false)
  assert.equal(updateCalls, 1)
  assert.equal(updates.at(-1).status, 'pending')
  assert.match(updates.at(-1).error, /Task changed/)
})

test('a background task-list refresh failure does not turn a persisted edit into a failed proposal', async () => {
  const updates = []
  let refreshError = null
  const editProposal = {
    taskId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', expectedUpdatedAt: '2030-04-01T00:00:00Z',
    updates: { dueAt: '2026-12-21T19:00:00+05:30', timezone: 'Asia/Kolkata' }, clearDue: false,
    confirmationKey: '11111111-1111-4111-8111-111111111111', status: 'pending',
  }
  const confirmed = await confirmTaskEditProposal({
    messageId: 'assistant-edit-refresh-failure', ownerUserId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    proposal: editProposal, controllers: new Map(), updateProposal: (value) => updates.push(value),
    updateTask: async (taskId, changes, options) => {
      assert.equal(taskId, editProposal.taskId)
      assert.deepEqual(changes, editProposal.updates)
      assert.equal(options.expectedUpdatedAt, editProposal.expectedUpdatedAt)
      assert.equal(options.idempotencyKey, editProposal.confirmationKey)
      return { id: taskId, ...changes }
    },
    // The real notifier dispatches a synchronous event; TaskAgenda performs its
    // reload independently and owns that reload's error state.
    notifyTasksUpdated: () => {
      Promise.reject(new Error('Your task list could not be reached. Please try again.'))
        .catch((error) => { refreshError = error })
    },
  })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(confirmed, true)
  assert.equal(updates.at(-1).status, 'saved')
  assert.equal(updates.at(-1).error, '')
  assert.match(refreshError.message, /task list could not be reached/)
})

test('task delete confirmation sends expected version once, double-confirm is blocked, refresh after success', async () => {
  let resolveDelete
  const calls = []
  const updates = []
  const events = []
  const deleteProposal = {
    taskId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', expectedUpdatedAt: '2030-04-01T00:00:00Z',
    confirmationKey: '11111111-1111-4111-8111-111111111111', status: 'pending',
  }
  const options = {
    messageId: 'assistant-task-delete', ownerUserId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    proposal: deleteProposal, controllers: new Map(),
    updateProposal: (value) => updates.push(value),
    deleteTask: (...args) => { calls.push(args); return new Promise((resolve) => { resolveDelete = resolve }) },
    notifyTasksUpdated: (id) => events.push(id),
  }
  const first = confirmTaskDeleteProposal(options)
  assert.equal(await confirmTaskDeleteProposal(options), false)
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], deleteProposal.taskId)
  assert.equal(calls[0][1].expectedUpdatedAt, deleteProposal.expectedUpdatedAt)
  assert.equal(calls[0][1].idempotencyKey, deleteProposal.confirmationKey)
  resolveDelete()
  assert.equal(await first, true)
  assert.equal(updates.at(-1).status, 'saved')
  assert.deepEqual(events, ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'])
})

test('task delete cancellation performs no API call and failure restores a retryable proposal', async () => {
  const deleteProposal = {
    taskId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', expectedUpdatedAt: '2030-04-01T00:00:00Z',
    confirmationKey: '11111111-1111-4111-8111-111111111111', status: 'pending',
  }
  const cancelUpdates = []
  assert.equal(cancelTaskProposal(deleteProposal, (value) => cancelUpdates.push(value)), true)
  assert.equal(cancelUpdates[0].status, 'cancelled')
  const updates = []
  const result = await confirmTaskDeleteProposal({
    messageId: 'assistant-delete-error', ownerUserId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    proposal: deleteProposal, controllers: new Map(), updateProposal: (value) => updates.push(value),
    deleteTask: async () => { throw new Error('The task deletion could not be reached. Please try again.') },
    notifyTasksUpdated() { assert.fail('failed delete must not refresh tasks') },
  })
  assert.equal(result, false)
  assert.equal(updates.at(-1).status, 'pending')
  assert.match(updates.at(-1).error, /could not be reached/)
})

test('action confirm executes once, refreshes tasks, and cancel makes zero calls', async () => {
  const action = {
    kind: 'task_plan', summary: 'Exam week', planTitle: 'Exam week',
    confirmationKey: '22222222-2222-4222-8222-222222222222', status: 'pending',
    tasks: [
      { title: 'Revise maths', description: '', dueAt: null, timezone: 'Asia/Kolkata' },
      { title: 'Revise physics', description: '', dueAt: null, timezone: 'Asia/Kolkata' },
    ],
  }
  const calls = []
  const updates = []
  const events = []
  const result = await confirmActionProposal({
    messageId: 'assistant-action', ownerUserId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    proposal: action, controllers: new Map(),
    updateProposal: (value) => updates.push(value),
    executeAction: async (proposal) => { calls.push(proposal); return { status: 'executed' } },
    notifyTasksUpdated: (userId) => events.push(userId),
  })
  assert.equal(result, true)
  assert.equal(calls.length, 1)
  assert.equal(updates.at(-1).status, 'saved')
  assert.deepEqual(events, ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'])
  // Cancel path: no execute call at all.
  const cancelUpdates = []
  assert.equal(cancelTaskProposal(action, (value) => cancelUpdates.push(value)), true)
  assert.equal(cancelUpdates[0].status, 'cancelled')
  assert.equal(calls.length, 1)
})

const studyProposal = {
  topic: 'chemistry organic', durationMinutes: 25,
  confirmationKey: '22222222-2222-4222-8222-222222222222', status: 'pending',
}

test('study confirm creates one idempotent session and opens it', async () => {
  const calls = []
  const updates = []
  const opened = []
  const controllers = new Map()
  const options = {
    messageId: 'assistant-study', proposal: studyProposal, controllers,
    updateProposal: (value) => updates.push(value),
    createStudySession: async (input, opts) => {
      calls.push({ input, opts })
      return { id: '33333333-3333-4333-8333-333333333333', topic: input.topic }
    },
    onSessionCreated: (session) => opened.push(session.id),
  }
  assert.equal(await confirmStudyProposal(options), true)
  // A second confirm on the saved proposal creates nothing more.
  assert.equal(await confirmStudyProposal({
    ...options, proposal: updates.at(-1),
  }), false)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].input.topic, 'chemistry organic')
  assert.equal(calls[0].input.durationMinutes, 25)
  assert.equal(calls[0].opts.idempotencyKey, studyProposal.confirmationKey)
  assert.equal(updates.at(-1).status, 'saved')
  assert.equal(updates.at(-1).sessionId, '33333333-3333-4333-8333-333333333333')
  assert.deepEqual(opened, ['33333333-3333-4333-8333-333333333333'])
})

test('study cancel creates nothing and failure stays retryable', async () => {
  const updates = []
  assert.equal(cancelTaskProposal(studyProposal, (value) => updates.push(value)), true)
  assert.equal(updates.at(-1).status, 'cancelled')

  const failed = []
  const result = await confirmStudyProposal({
    messageId: 'assistant-study', proposal: studyProposal, controllers: new Map(),
    updateProposal: (value) => failed.push(value),
    createStudySession: async () => { throw new Error('Study service unavailable.') },
    onSessionCreated() { assert.fail('failed create must not open a session') },
  })
  assert.equal(result, false)
  assert.equal(failed.at(-1).status, 'pending')
  assert.equal(failed.at(-1).confirmationKey, studyProposal.confirmationKey)
})
