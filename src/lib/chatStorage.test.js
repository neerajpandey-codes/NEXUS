import assert from 'node:assert/strict'
import { test } from 'node:test'
import { initialConversations } from '../data/chatData.js'
import {
  CHAT_STORAGE_KEY,
  getChatStorageKey,
  loadChatStateResult,
  appendConversationMessage,
  attachDocumentToConversation,
  createConversation,
  deleteConversation,
  loadChatState,
  makeConversationTitle,
  removeDocumentFromConversation,
  renameConversation,
  saveChatState,
} from './chatStorage.js'

const USER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const USER_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

class MemoryStorage {
  values = new Map()

  getItem(key) { return this.values.get(key) ?? null }
  setItem(key, value) { this.values.set(key, value) }
  removeItem(key) { this.values.delete(key) }
}

test('saved conversations restore after a simulated page refresh', () => {
  const storage = new MemoryStorage()
  const conversation = createConversation()
  const withUser = appendConversationMessage([conversation], conversation.id, {
    id: 'user-1', role: 'user', content: 'Remember this detail', time: 'Now',
  })
  const withAssistant = appendConversationMessage(withUser, conversation.id, {
    id: 'assistant-1', role: 'assistant', content: 'I will remember it.', time: 'Now',
  })

  assert.equal(saveChatState(USER_A, withAssistant, conversation.id, storage), true)
  const restored = loadChatState(USER_A, storage)

  assert.equal(restored.activeId, conversation.id)
  assert.deepEqual(restored.conversations[0].messages.map(({ role, content }) => ({ role, content })), [
    { role: 'user', content: 'Remember this detail' },
    { role: 'assistant', content: 'I will remember it.' },
  ])
})

test('pending task-edit clarification marker survives account-scoped chat persistence', () => {
  const storage = new MemoryStorage()
  const conversation = createConversation()
  const messages = appendConversationMessage([conversation], conversation.id, {
    id: 'user-edit', role: 'user', content: 'Change my DSA practice task to 7 PM.',
  })
  const withClarification = appendConversationMessage(messages, conversation.id, {
    id: 'assistant-clarification', role: 'assistant', content: 'Which date should I use?',
    taskEditPending: true,
  })

  assert.equal(saveChatState(USER_A, withClarification, conversation.id, storage), true)
  const restored = loadChatState(USER_A, storage).conversations[0].messages
  assert.equal(restored[1].taskEditPending, true)
  assert.equal(loadChatState(USER_B, storage), null)
})

test('a pending task proposal and its retry key persist only in the active user chat namespace', () => {
  const storage = new MemoryStorage()
  const conversation = createConversation()
  const withProposal = appendConversationMessage([conversation], conversation.id, {
    id: 'assistant-task', role: 'assistant', content: 'Please review and confirm.',
    taskProposal: {
      title: 'Practise DSA', description: '', dueAt: null, timezone: 'UTC',
      confirmationKey: '11111111-1111-4111-8111-111111111111', status: 'pending',
    },
  })
  saveChatState(USER_A, withProposal, conversation.id, storage)
  assert.equal(loadChatState(USER_A, storage).conversations[0].messages[0].taskProposal.status, 'pending')
  assert.equal(loadChatState(USER_A, storage).conversations[0].messages[0].taskProposal.confirmationKey, '11111111-1111-4111-8111-111111111111')
  assert.equal(loadChatState(USER_B, storage), null)
})

test('an interrupted task save returns to pending after restoring chat state', () => {
  const storage = new MemoryStorage()
  const conversation = createConversation()
  const saving = appendConversationMessage([conversation], conversation.id, {
    id: 'assistant-task-saving', role: 'assistant', content: 'Review this task.',
    taskProposal: {
      title: 'Practise DSA', description: '', dueAt: null, timezone: 'UTC',
      confirmationKey: '11111111-1111-4111-8111-111111111111', status: 'saving',
    },
  })
  saveChatState(USER_A, saving, conversation.id, storage)
  assert.equal(loadChatState(USER_A, storage).conversations[0].messages[0].taskProposal.status, 'pending')
})

test('pending task edit proposal is persisted only in its account namespace and resumes safely after refresh', () => {
  const storage = new MemoryStorage()
  const conversation = createConversation()
  const messages = appendConversationMessage([conversation], conversation.id, {
    id: 'assistant-edit-saving', role: 'assistant', content: 'Review this task edit.',
    taskEditProposal: {
      taskId: USER_A,
      expectedUpdatedAt: '2030-04-01T00:00:00Z',
      existing: {
        id: USER_A, title: 'Practise DSA', description: '', dueAt: null, timezone: 'UTC',
        status: 'pending', createdAt: '2030-04-01T00:00:00Z', updatedAt: '2030-04-01T00:00:00Z', completedAt: null,
      },
      updates: { title: 'NEXUS development' },
      clearDue: false,
      confirmationKey: '11111111-1111-4111-8111-111111111111',
      status: 'saving',
    },
  })
  saveChatState(USER_A, messages, conversation.id, storage)
  const restored = loadChatState(USER_A, storage).conversations[0].messages[0].taskEditProposal
  assert.equal(restored.status, 'pending')
  assert.equal(restored.existing.title, 'Practise DSA')
  assert.deepEqual(restored.updates, { title: 'NEXUS development' })
  assert.equal(loadChatState(USER_B, storage), null)
})

test('web search setting and assistant citation metadata restore after refresh', () => {
  const storage = new MemoryStorage()
  const conversation = { ...createConversation(), webSearchEnabled: true }
  const messages = appendConversationMessage([conversation], conversation.id, {
    id: 'assistant-source', role: 'assistant', content: 'Grounded answer',
    sources: [{ title: 'Official documentation', url: 'https://example.com/docs' }],
  })

  saveChatState(USER_A, messages, conversation.id, storage)
  const restored = loadChatState(USER_A, storage)

  assert.equal(restored.conversations[0].webSearchEnabled, true)
  assert.deepEqual(restored.conversations[0].messages[0].sources, [
    { title: 'Official documentation', url: 'https://example.com/docs' },
  ])
})

test('invalid citation URLs are not persisted', () => {
  const storage = new MemoryStorage()
  const conversation = createConversation()
  const messages = appendConversationMessage([conversation], conversation.id, {
    id: 'assistant-source', role: 'assistant', content: 'Answer',
    sources: [{ title: 'Bad link', url: 'javascript:alert(1)' }],
  })

  saveChatState(USER_A, messages, conversation.id, storage)

  assert.equal('sources' in loadChatState(USER_A, storage).conversations[0].messages[0], false)
})

test('new conversations get unique IDs and retain independent histories when switched', () => {
  const storage = new MemoryStorage()
  const first = createConversation()
  const second = createConversation()
  assert.notEqual(first.id, second.id)
  const conversations = appendConversationMessage(
    appendConversationMessage([first, second], first.id, {
      id: 'first-user', role: 'user', content: 'First conversation',
    }),
    second.id,
    { id: 'second-user', role: 'user', content: 'Second conversation' },
  )

  saveChatState(USER_A, conversations, second.id, storage)
  const restored = loadChatState(USER_A, storage)

  assert.equal(restored.activeId, second.id)
  assert.deepEqual(restored.conversations.find(({ id }) => id === first.id).messages.map((m) => m.content), ['First conversation'])
  assert.deepEqual(restored.conversations.find(({ id }) => id === second.id).messages.map((m) => m.content), ['Second conversation'])
})

test('appending a message moves its conversation to the front of recent history', () => {
  const first = createConversation()
  const second = createConversation()
  const conversations = appendConversationMessage([first, second], second.id, {
    id: 'recent-message', role: 'user', content: 'Newest saved prompt',
  })

  assert.equal(conversations[0].id, second.id)
  assert.equal(conversations[0].messages[0].content, 'Newest saved prompt')
})

test('conversations can be renamed and individually deleted', () => {
  const storage = new MemoryStorage()
  const first = createConversation()
  const second = createConversation()
  const renamed = renameConversation([first, second], first.id, 'Project planning')
  const remaining = deleteConversation(renamed, second.id)

  saveChatState(USER_A, remaining, first.id, storage)

  assert.deepEqual(loadChatState(USER_A, storage).conversations.map(({ title }) => title), ['Project planning'])
  assert.equal(loadChatState(USER_A, storage).conversations[0].titleIsCustom, true)
})

test('default title comes from the first user message', () => {
  assert.equal(makeConversationTitle('  Plan   my next project  '), 'Plan my next project')
})

test('demo messages and unrecognized secret fields are not persisted', () => {
  const storage = new MemoryStorage()
  const demo = initialConversations[0]
  const mixed = {
    ...demo,
    isDemo: false,
    apiKey: 'must not be stored',
    messages: [
      ...demo.messages,
      { id: 'real-1', role: 'user', content: 'A real follow-up' },
    ],
  }

  saveChatState(USER_A, [mixed], mixed.id, storage)
  const raw = storage.getItem(getChatStorageKey(USER_A))
  const restored = loadChatState(USER_A, storage)

  assert.equal(raw.includes('must not be stored'), false)
  assert.deepEqual(restored.conversations[0].messages.map((message) => message.content), ['A real follow-up'])
})

test('corrupted LocalStorage content is cleared safely', () => {
  const storage = new MemoryStorage()
  const userKey = getChatStorageKey(USER_A)
  storage.setItem(userKey, '{not valid json')

  assert.equal(loadChatState(USER_A, storage), null)
  assert.equal(storage.getItem(userKey), null)
})

test('chat storage reports unreadable saved state for dashboard error feedback', () => {
  const storage = new MemoryStorage()
  storage.setItem(getChatStorageKey(USER_A), '{malformed')

  const result = loadChatStateResult(USER_A, storage)

  assert.equal(result.state, null)
  assert.match(result.error, /could not be read/)
  assert.equal(storage.getItem(getChatStorageKey(USER_A)), null)
})

test('invalid stored conversation records are ignored without breaking valid history', () => {
  const storage = new MemoryStorage()
  storage.setItem(getChatStorageKey(USER_A), JSON.stringify({
    version: 1,
    activeId: 'valid',
    conversations: [
      { id: 'bad', title: 'Bad record', messages: 'not a list' },
      { id: 'valid', title: 'Good record', messages: [{ id: 'm1', role: 'user', content: 'Hi', apiKey: 'discard' }] },
    ],
  }))

  const restored = loadChatState(USER_A, storage)

  assert.equal(restored.activeId, 'valid')
  assert.equal(restored.conversations.length, 1)
  assert.equal('apiKey' in restored.conversations[0].messages[0], false)
})

test('PDF attachments stay on their conversation and metadata excludes extracted text', () => {
  const storage = new MemoryStorage()
  const first = createConversation()
  const second = createConversation()
  const document = {
    documentId: 'doc-1', filename: 'brief.pdf', pageCount: 3,
    characterCount: 18, extractedText: 'private extracted text',
  }
  const attached = attachDocumentToConversation([first, second], first.id, document)

  saveChatState(USER_A, attached, first.id, storage)
  const raw = storage.getItem(getChatStorageKey(USER_A))
  const restored = loadChatState(USER_A, storage)

  assert.equal(raw.includes('private extracted text'), false)
  assert.deepEqual(restored.conversations[0].documents, [{
    documentId: 'doc-1', filename: 'brief.pdf', pageCount: 3, characterCount: 18,
  }])
  assert.deepEqual(restored.conversations[1].documents, [])
  assert.deepEqual(removeDocumentFromConversation(attached, first.id, 'doc-1')[0].documents, [])
})

test('chat data is namespaced by user UUID and account switching loads only that user', () => {
  const storage = new MemoryStorage()
  const firstUserConversation = {
    ...createConversation(), id: 'same-conversation', title: 'Guest private chat',
    messages: [{ id: 'a1', role: 'user', content: 'Guest-only content' }],
  }
  const secondUserConversation = {
    ...createConversation(), id: 'same-conversation', title: 'Account private chat',
    messages: [{ id: 'b1', role: 'user', content: 'Account-only content' }],
  }

  saveChatState(USER_A, [firstUserConversation], firstUserConversation.id, storage)
  saveChatState(USER_B, [secondUserConversation], secondUserConversation.id, storage)

  assert.match(getChatStorageKey(USER_A), new RegExp(`^${CHAT_STORAGE_KEY}:`))
  assert.equal(loadChatState(USER_A, storage).conversations[0].messages[0].content, 'Guest-only content')
  assert.equal(loadChatState(USER_B, storage).conversations[0].messages[0].content, 'Account-only content')

  saveChatState(USER_A, deleteConversation([firstUserConversation], firstUserConversation.id), null, storage)
  assert.equal(loadChatState(USER_A, storage).conversations.length, 0)
  assert.equal(loadChatState(USER_B, storage).conversations[0].messages[0].content, 'Account-only content')
})

test('legacy unscoped chat history stays untouched and is never exposed or assigned', () => {
  const storage = new MemoryStorage()
  const legacyValue = JSON.stringify({
    version: 1,
    activeId: 'legacy',
    conversations: [{
      id: 'legacy', title: 'Legacy private chat',
      messages: [{ id: 'legacy-message', role: 'user', content: 'Unassigned legacy content' }],
    }],
  })
  storage.setItem(CHAT_STORAGE_KEY, legacyValue)

  assert.equal(loadChatState(USER_A, storage), null)
  assert.equal(loadChatState(USER_B, storage), null)
  assert.equal(saveChatState(null, [], null, storage), false)
  assert.equal(storage.getItem(CHAT_STORAGE_KEY), legacyValue)
  assert.equal(storage.getItem(getChatStorageKey(USER_A)), null)
  assert.equal(storage.getItem(getChatStorageKey(USER_B)), null)
})

test('guest and permanent UUIDs use valid, separate chat namespaces', () => {
  assert.notEqual(getChatStorageKey(USER_A), getChatStorageKey(USER_B))
  assert.equal(getChatStorageKey('not-a-user-id'), null)
  assert.equal(loadChatState(null, new MemoryStorage()), null)
})

test('pending task delete proposal and marker persist only in their account namespace and resume after refresh', () => {
  const storage = new MemoryStorage()
  const conversation = createConversation()
  const messages = appendConversationMessage([conversation], conversation.id, {
    id: 'assistant-delete-saving', role: 'assistant', content: 'Review this task deletion.',
    taskDeletePending: true,
    taskDeleteProposal: {
      taskId: USER_A,
      expectedUpdatedAt: '2030-04-01T00:00:00Z',
      existing: {
        id: USER_A, title: 'DSA practice', description: '', dueAt: null, timezone: 'UTC',
        status: 'pending', createdAt: '2030-04-01T00:00:00Z', updatedAt: '2030-04-01T00:00:00Z', completedAt: null,
      },
      confirmationKey: '11111111-1111-4111-8111-111111111111',
      status: 'saving',
    },
  })
  saveChatState(USER_A, messages, conversation.id, storage)
  const restored = loadChatState(USER_A, storage).conversations[0].messages[0]
  assert.equal(restored.taskDeletePending, true)
  assert.equal(restored.taskDeleteProposal.status, 'pending')
  assert.equal(restored.taskDeleteProposal.existing.title, 'DSA practice')
  assert.equal(restored.taskDeleteProposal.confirmationKey, '11111111-1111-4111-8111-111111111111')
  assert.equal(loadChatState(USER_B, storage), null)
})

test('a study proposal persists with its confirmation key and saving restores to pending', () => {
  const storage = new MemoryStorage()
  const conversation = createConversation()
  const withProposal = appendConversationMessage([conversation], conversation.id, {
    id: 'assistant-study', role: 'assistant', content: 'Confirm to start studying.',
    studyProposal: {
      topic: 'chemistry organic', durationMinutes: 25,
      confirmationKey: '22222222-2222-4222-8222-222222222222', status: 'saving',
    },
  })
  saveChatState(USER_A, withProposal, conversation.id, storage)
  const restored = loadChatState(USER_A, storage).conversations[0].messages[0].studyProposal
  assert.equal(restored.topic, 'chemistry organic')
  assert.equal(restored.durationMinutes, 25)
  assert.equal(restored.confirmationKey, '22222222-2222-4222-8222-222222222222')
  assert.equal(restored.status, 'pending')
  assert.equal(loadChatState(USER_B, storage), null)
})
