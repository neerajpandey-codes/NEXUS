import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getImageActivityTrend, loadUserAnalytics, loadUserImageAnalytics, summarizeChatHistory } from './analyticsData.js'

const USER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const USER_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const NOW = new Date('2026-11-10T12:00:00.000Z')

test('chat summary counts only real non-error messages from user-scoped history', () => {
  const summary = summarizeChatHistory({ conversations: [
    { id: 'a', isDemo: false, messages: [
      { role: 'user', content: 'Question' },
      { role: 'assistant', content: 'Answer' },
      { role: 'assistant', content: 'Failed', isError: true },
    ] },
    { id: 'demo', isDemo: true, messages: [{ role: 'user', content: 'Demo' }] },
  ] })
  assert.equal(summary.conversationCount, 1)
  assert.equal(summary.successfulResponseCount, 1)
  assert.equal(summary.messageCount, 2)
})

test('account switching requests chat and PDF data only under the requested UUID', async () => {
  const ownersRequested = []
  const chatByOwner = new Map([
    [USER_A, { state: { conversations: [{ id: 'a', title: 'A chat', messages: [{ role: 'user', content: 'A' }, { role: 'assistant', content: 'Answer A' }] }] }, error: null }],
    [USER_B, { state: { conversations: [{ id: 'b', title: 'B chat', messages: [{ role: 'user', content: 'B' }, { role: 'assistant', content: 'Answer B' }] }] }, error: null }],
  ])
  const dependencies = {
    getChat: (userId) => { ownersRequested.push(['chat', userId]); return chatByOwner.get(userId) },
    getDocuments: async (userId) => { ownersRequested.push(['pdf', userId]); return userId === USER_A ? 2 : 1 },
    getImages: async () => ({ total: 0, trendImages: [], recentImages: [] }),
  }

  const accountA = await loadUserAnalytics(USER_A, dependencies)
  const accountB = await loadUserAnalytics(USER_B, dependencies)
  assert.equal(summarizeChatHistory(accountA.chatState).conversations[0].title, 'A chat')
  assert.equal(summarizeChatHistory(accountB.chatState).conversations[0].title, 'B chat')
  assert.equal(accountA.documentCount, 2)
  assert.equal(accountB.documentCount, 1)
  assert.deepEqual(ownersRequested.map(([, owner]) => owner), [USER_A, USER_A, USER_B, USER_B])
})

test('guest and permanent UUIDs use the same owner-scoped analytics sources', async () => {
  const owners = []
  for (const userId of [USER_A, USER_B]) {
    const result = await loadUserAnalytics(userId, {
      getChat: (owner) => { owners.push(owner); return { state: { conversations: [] }, error: null } },
      getDocuments: async (owner) => { owners.push(owner); return 0 },
      getImages: async () => ({ total: 0, trendImages: [], recentImages: [] }),
    })
    assert.equal(result.documentCount, 0)
  }
  assert.deepEqual(owners, [USER_A, USER_A, USER_B, USER_B])
})

test('empty chat, PDF and image histories produce genuine zero counts and an empty trend', async () => {
  const data = await loadUserAnalytics(USER_A, {
    getChat: () => ({ state: { conversations: [] }, error: null }),
    getDocuments: async () => 0,
    getImages: async () => ({ total: 0, trendImages: [], recentImages: [] }),
  })
  assert.deepEqual(summarizeChatHistory(data.chatState), { conversationCount: 0, successfulResponseCount: 0, messageCount: 0, conversations: [] })
  assert.equal(data.documentCount, 0)
  assert.equal(data.imageAnalytics.total, 0)
  assert.equal(getImageActivityTrend([], 7, NOW).datedInRange, 0)
})

test('image history reads metadata pages only and stops at records older than the 90-day trend window', async () => {
  const calls = []
  const pages = new Map([
    [0, { total: 3, items: [
      { image_id: 'new', prompt: 'Recent', created_at: '2026-11-09T12:00:00Z' },
      { image_id: 'mid', prompt: 'Recent too', created_at: '2026-10-01T12:00:00Z' },
    ] }],
    [2, { total: 3, items: [{ image_id: 'old', prompt: 'Old', created_at: '2026-01-01T12:00:00Z' }] }],
  ])
  const result = await loadUserImageAnalytics({
    now: NOW,
    getPage: async (options) => { calls.push(options); return pages.get(options.offset) },
  })
  assert.equal(result.total, 3)
  assert.deepEqual(result.recentImages.map((image) => image.imageId), ['new', 'mid'])
  assert.deepEqual(calls.map(({ offset }) => offset), [0, 2])
  assert.ok(calls.every(({ limit }) => limit === 100))
})

test('image history failures and PDF storage failures are reported independently', async () => {
  const data = await loadUserAnalytics(USER_A, {
    getChat: () => ({ state: null, error: 'Saved chat history could not be read.' }),
    getDocuments: async () => { throw new Error('storage detail') },
    getImages: async () => { throw new Error('server detail') },
  })
  assert.equal(data.chatError, 'Saved chat history could not be read.')
  assert.equal(data.documentError, 'PDF counts are unavailable from browser storage.')
  assert.equal(data.imageError, 'Image history is unavailable right now.')
  assert.equal(JSON.stringify(data).includes('server detail'), false)
  assert.equal(JSON.stringify(data).includes('storage detail'), false)
})

test('trend bins use real timestamps and report missing timestamps instead of estimating', () => {
  const trend = getImageActivityTrend([
    { created_at: '2026-11-10T01:00:00Z' },
    { created_at: '2026-11-10T22:00:00Z' },
    { created_at: '2026-11-09T10:00:00Z' },
    { created_at: 'not-a-date' },
  ], 7, NOW)
  assert.equal(trend.datedInRange, 3)
  assert.equal(trend.undated, 1)
  assert.equal(trend.counts.at(-1), 2)
  assert.equal(trend.counts.at(-2), 1)
  assert.equal(getImageActivityTrend([{ created_at: 'invalid' }], 7, NOW).datedInRange, 0)
})

test('only reliable metrics are represented; token, cost, latency and model usage are absent', () => {
  const summary = summarizeChatHistory({ conversations: [] })
  const serialized = JSON.stringify({ summary, image: { total: 0 }, documents: 0 })
  assert.doesNotMatch(serialized, /tokens|cost|latency|provider share|performance/i)
})
