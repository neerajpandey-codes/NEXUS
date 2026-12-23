import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createConversation } from './chatStorage.js'
import { saveChatState } from './chatStorage.js'
import { summarizeChatHistory } from './analyticsData.js'
import {
  dispatchDashboardPrompt,
  getDashboardChatState,
  getDashboardMetrics,
  getRecentUserPrompts,
  openDashboardPrompt,
} from './dashboardWorkspace.js'

const GUEST_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const PERMANENT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

class MemoryStorage {
  values = new Map()
  getItem(key) { return this.values.get(key) ?? null }
  setItem(key, value) { this.values.set(key, value) }
  removeItem(key) { this.values.delete(key) }
}

test('Dashboard prompt navigation queues the exact prompt before opening AI Assistant', () => {
  const calls = []
  const opened = openDashboardPrompt('  Explain this design  ', {
    createId: () => 'request-1',
    ownerUserId: GUEST_ID,
    setLaunchRequest: (request) => calls.push(['queue', request]),
    navigate: (page) => calls.push(['navigate', page]),
  })

  assert.equal(opened, true)
  assert.deepEqual(calls, [
    ['queue', { id: 'request-1', prompt: 'Explain this design', ownerUserId: GUEST_ID }],
    ['navigate', 'AI Assistant'],
  ])
})

test('AI Chat dispatches the Dashboard prompt to its existing submit handler exactly once', () => {
  const submitted = []
  assert.equal(dispatchDashboardPrompt({ id: 'request-2', prompt: 'Draft a project brief' }, (prompt) => submitted.push(prompt)), true)
  assert.deepEqual(submitted, ['Draft a project brief'])
  assert.equal(dispatchDashboardPrompt({ id: 'empty', prompt: '  ' }, () => assert.fail('Must not submit empty prompt')), false)
})

test('recent prompts and metrics come only from the selected user saved history', () => {
  const storage = new MemoryStorage()
  const guestConversation = {
    ...createConversation(),
    title: 'Guest notes',
    documents: [
      { documentId: 'pdf-1', filename: 'one.pdf', pageCount: 1, characterCount: 10 },
      { documentId: 'pdf-2', filename: 'two.pdf', pageCount: 2, characterCount: 20 },
    ],
    messages: [
      { id: 'g1', role: 'user', content: 'Guest prompt' },
      { id: 'ga1', role: 'assistant', content: 'Answer', sources: [{ title: 'Source', url: 'https://example.com' }] },
    ],
  }
  const permanentConversation = {
    ...createConversation(),
    title: 'Account notes',
    messages: [{ id: 'p1', role: 'user', content: 'Permanent user prompt' }, { id: 'pa1', role: 'assistant', content: 'Permanent answer' }],
  }
  saveChatState(GUEST_ID, [guestConversation], guestConversation.id, storage)
  saveChatState(PERMANENT_ID, [permanentConversation], permanentConversation.id, storage)
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage })
  try {
    const guest = getDashboardChatState(GUEST_ID)
    const permanent = getDashboardChatState(PERMANENT_ID)
    const guestPrompts = getRecentUserPrompts(guest.state)
    assert.deepEqual(guestPrompts.map((item) => item.prompt), ['Guest prompt'])
    assert.equal(guestPrompts[0].conversationId, guestConversation.id)
    assert.deepEqual(getRecentUserPrompts(permanent.state).map((item) => item.prompt), ['Permanent user prompt'])
    assert.deepEqual(getDashboardMetrics(guest.state).map(({ label, value }) => ({ label, value })), [
      { label: 'Conversations', value: 1 },
      { label: 'Successful chat messages', value: 2 },
    ])
    const analyticsSummary = summarizeChatHistory(guest.state)
    assert.deepEqual(getDashboardMetrics(guest.state).map(({ value }) => value), [
      analyticsSummary.conversationCount,
      analyticsSummary.messageCount,
    ])
  } finally {
    if (previousStorage) Object.defineProperty(globalThis, 'localStorage', previousStorage)
    else delete globalThis.localStorage
  }
})

test('empty or missing account history produces zero real metrics and an empty prompt list', () => {
  assert.deepEqual(getRecentUserPrompts(null), [])
  assert.deepEqual(getDashboardMetrics(null).map(({ value }) => value), [0, 0])
})

test('metric labels do not assert invented time, tokens, or provider usage', () => {
  const labels = getDashboardMetrics(null).map(({ label, detail }) => `${label} ${detail}`).join(' ').toLowerCase()
  assert.match(labels, /successful chat messages/)
  assert.doesNotMatch(labels, /time saved|tokens|engagement score|latency|active models/)
})
