import { normalizeSources } from './sources.js'

export const CHAT_STORAGE_KEY = 'nexus-chat-history-v1'
const USER_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function getChatStorageKey(userId) {
  if (typeof userId !== 'string' || !USER_ID_PATTERN.test(userId)) return null
  return `${CHAT_STORAGE_KEY}:${userId.toLowerCase()}`
}

const getBrowserStorage = () => {
  try {
    return globalThis.localStorage ?? null
  } catch {
    return null
  }
}

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

const normalizeMessage = (message) => {
  if (!isRecord(message) || message.isDemo || !['user', 'assistant'].includes(message.role)) return null
  if (typeof message.id !== 'string' || typeof message.content !== 'string' || !message.content.trim()) return null
  const normalized = { id: message.id, role: message.role, content: message.content }
  if (typeof message.time === 'string') normalized.time = message.time
  if (message.isError === true) normalized.isError = true
  if (message.role === 'assistant' && message.taskEditPending === true) normalized.taskEditPending = true
  if (message.role === 'assistant' && message.taskDeletePending === true) normalized.taskDeletePending = true
  const sources = normalizeSources(message.sources)
  if (sources.length) normalized.sources = sources
  const proposal = message.taskProposal
  if (isRecord(proposal)
    && typeof proposal.title === 'string' && proposal.title.trim() && proposal.title.length <= 160
    && typeof proposal.description === 'string' && proposal.description.length <= 2_000
    && (proposal.dueAt === null || typeof proposal.dueAt === 'string' && Number.isFinite(Date.parse(proposal.dueAt)))
    && typeof proposal.timezone === 'string' && proposal.timezone.length <= 64
    && typeof proposal.confirmationKey === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(proposal.confirmationKey)
    && ['pending', 'saving', 'saved', 'cancelled'].includes(proposal.status)) {
    normalized.taskProposal = {
      title: proposal.title.trim(), description: proposal.description,
      dueAt: proposal.dueAt, timezone: proposal.timezone,
      confirmationKey: proposal.confirmationKey, status: proposal.status === 'saving' ? 'pending' : proposal.status,
    }
    if (typeof proposal.error === 'string' && proposal.error.length <= 300) normalized.taskProposal.error = proposal.error
  }
  const editProposal = message.taskEditProposal
  if (isRecord(editProposal) && typeof editProposal.taskId === 'string' && USER_ID_PATTERN.test(editProposal.taskId)
    && typeof editProposal.expectedUpdatedAt === 'string' && Number.isFinite(Date.parse(editProposal.expectedUpdatedAt))
    && typeof editProposal.confirmationKey === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(editProposal.confirmationKey)
    && isRecord(editProposal.existing) && editProposal.existing.id === editProposal.taskId
    && typeof editProposal.existing.title === 'string' && editProposal.existing.title.trim()
    && typeof editProposal.existing.description === 'string'
    && (editProposal.existing.dueAt === null || typeof editProposal.existing.dueAt === 'string' && Number.isFinite(Date.parse(editProposal.existing.dueAt)))
    && typeof editProposal.existing.timezone === 'string'
    && ['pending', 'completed'].includes(editProposal.existing.status)
    && typeof editProposal.existing.createdAt === 'string' && typeof editProposal.existing.updatedAt === 'string'
    && ['pending', 'saving', 'saved', 'cancelled'].includes(editProposal.status)
    && typeof editProposal.clearDue === 'boolean'
    && isRecord(editProposal.updates)) {
    const updates = {}
    if (typeof editProposal.updates.title === 'string' && editProposal.updates.title.trim() && editProposal.updates.title.length <= 160) updates.title = editProposal.updates.title.trim()
    if (typeof editProposal.updates.description === 'string' && editProposal.updates.description.length <= 2_000) updates.description = editProposal.updates.description
    if (Object.hasOwn(editProposal.updates, 'dueAt')
      && (editProposal.updates.dueAt === null || typeof editProposal.updates.dueAt === 'string' && Number.isFinite(Date.parse(editProposal.updates.dueAt)))) updates.dueAt = editProposal.updates.dueAt
    if (typeof editProposal.updates.timezone === 'string' && editProposal.updates.timezone.length <= 64) updates.timezone = editProposal.updates.timezone
    if (Object.keys(updates).length) {
      normalized.taskEditProposal = {
        taskId: editProposal.taskId,
        expectedUpdatedAt: editProposal.expectedUpdatedAt,
        existing: editProposal.existing,
        updates,
        clearDue: editProposal.clearDue,
        confirmationKey: editProposal.confirmationKey,
        status: editProposal.status === 'saving' ? 'pending' : editProposal.status,
      }
      if (typeof editProposal.error === 'string' && editProposal.error.length <= 300) normalized.taskEditProposal.error = editProposal.error
    }
  }
  const deleteProposal = message.taskDeleteProposal
  if (isRecord(deleteProposal) && typeof deleteProposal.taskId === 'string' && USER_ID_PATTERN.test(deleteProposal.taskId)
    && typeof deleteProposal.expectedUpdatedAt === 'string' && Number.isFinite(Date.parse(deleteProposal.expectedUpdatedAt))
    && typeof deleteProposal.confirmationKey === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(deleteProposal.confirmationKey)
    && isRecord(deleteProposal.existing) && deleteProposal.existing.id === deleteProposal.taskId
    && typeof deleteProposal.existing.title === 'string' && deleteProposal.existing.title.trim()
    && typeof deleteProposal.existing.description === 'string'
    && (deleteProposal.existing.dueAt === null || typeof deleteProposal.existing.dueAt === 'string' && Number.isFinite(Date.parse(deleteProposal.existing.dueAt)))
    && typeof deleteProposal.existing.timezone === 'string'
    && ['pending', 'completed'].includes(deleteProposal.existing.status)
    && typeof deleteProposal.existing.createdAt === 'string' && typeof deleteProposal.existing.updatedAt === 'string'
    && ['pending', 'saving', 'saved', 'cancelled'].includes(deleteProposal.status)) {
    normalized.taskDeleteProposal = {
      taskId: deleteProposal.taskId,
      expectedUpdatedAt: deleteProposal.expectedUpdatedAt,
      existing: deleteProposal.existing,
      confirmationKey: deleteProposal.confirmationKey,
      status: deleteProposal.status === 'saving' ? 'pending' : deleteProposal.status,
    }
    if (typeof deleteProposal.error === 'string' && deleteProposal.error.length <= 300) normalized.taskDeleteProposal.error = deleteProposal.error
  }
  return normalized
}

const normalizeDocumentMetadata = (document) => {
  if (!isRecord(document) || typeof document.documentId !== 'string' || !document.documentId.trim()) return null
  if (typeof document.filename !== 'string') return null
  if (!Number.isInteger(document.pageCount) || !Number.isInteger(document.characterCount)) return null
  return {
    documentId: document.documentId,
    filename: document.filename.slice(0, 255),
    pageCount: document.pageCount,
    characterCount: document.characterCount,
  }
}

const normalizeConversation = (conversation) => {
  if (!isRecord(conversation) || typeof conversation.id !== 'string' || !conversation.id.trim()) return null
  if (typeof conversation.title !== 'string' || !Array.isArray(conversation.messages)) return null
  const messages = conversation.messages.map(normalizeMessage).filter(Boolean)
  if (conversation.isDemo && messages.length === 0) return null
  const documents = []
  const documentIds = new Set()
  for (const document of Array.isArray(conversation.documents) ? conversation.documents : []) {
    const metadata = normalizeDocumentMetadata(document)
    if (!metadata || documentIds.has(metadata.documentId)) continue
    documentIds.add(metadata.documentId)
    documents.push(metadata)
  }
  return {
    id: conversation.id,
    title: conversation.title.trim() || 'New conversation',
    updated: typeof conversation.updated === 'string' ? conversation.updated : 'Just now',
    titleIsCustom: conversation.titleIsCustom === true,
    webSearchEnabled: conversation.webSearchEnabled === true,
    isDemo: false,
    messages,
    documents,
  }
}

export function loadChatStateResult(userId, storage = getBrowserStorage()) {
  const key = getChatStorageKey(userId)
  if (!key) return { state: null, error: null }
  if (!storage) return { state: null, error: 'Browser chat storage is unavailable.' }
  try {
    const raw = storage.getItem(key)
    if (raw === null) return { state: null, error: null }
    const saved = JSON.parse(raw)
    if (!isRecord(saved) || saved.version !== 1 || !Array.isArray(saved.conversations)) {
      storage.removeItem(key)
      return { state: null, error: 'Saved chat history could not be read.' }
    }

    const conversations = []
    const ids = new Set()
    for (const item of saved.conversations) {
      const conversation = normalizeConversation(item)
      if (!conversation || ids.has(conversation.id)) continue
      ids.add(conversation.id)
      conversations.push(conversation)
    }
    const activeId = conversations.some((conversation) => conversation.id === saved.activeId)
      ? saved.activeId
      : conversations[0]?.id ?? null
    return { state: { conversations, activeId }, error: null }
  } catch {
    try { storage.removeItem(key) } catch { /* Storage may be unavailable. */ }
    return { state: null, error: 'Saved chat history could not be read.' }
  }
}

export function loadChatState(userId, storage = getBrowserStorage()) {
  return loadChatStateResult(userId, storage).state
}

export function saveChatState(userId, conversations, activeId, storage = getBrowserStorage()) {
  const key = getChatStorageKey(userId)
  if (!key || !storage) return false
  const safeConversations = []
  const ids = new Set()
  for (const item of conversations) {
    const conversation = normalizeConversation(item)
    if (!conversation || ids.has(conversation.id)) continue
    ids.add(conversation.id)
    safeConversations.push(conversation)
  }
  const safeActiveId = safeConversations.some((conversation) => conversation.id === activeId)
    ? activeId
    : safeConversations[0]?.id ?? null
  try {
    storage.setItem(key, JSON.stringify({
      version: 1,
      activeId: safeActiveId,
      conversations: safeConversations,
    }))
    return true
  } catch {
    return false
  }
}

export function createConversation() {
  const randomId = globalThis.crypto?.randomUUID?.()
    ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`
  return {
    id: `conversation-${randomId}`,
    title: 'New conversation',
    titleIsCustom: false,
    webSearchEnabled: false,
    updated: 'Just now',
    isDemo: false,
    messages: [],
  }
}

export function appendConversationMessage(conversations, conversationId, message) {
  const conversation = conversations.find((item) => item.id === conversationId)
  if (!conversation) return conversations
  const updated = { ...conversation, updated: 'Just now', messages: [...conversation.messages, message] }
  return [updated, ...conversations.filter((item) => item.id !== conversationId)]
}

export function attachDocumentToConversation(conversations, conversationId, document) {
  return conversations.map((conversation) => conversation.id === conversationId
    ? {
        ...conversation,
        isDemo: false,
        documents: [
          ...(conversation.documents ?? []).filter((item) => item.documentId !== document.documentId),
          document,
        ],
      }
    : conversation)
}

export function removeDocumentFromConversation(conversations, conversationId, documentId) {
  return conversations.map((conversation) => conversation.id === conversationId
    ? { ...conversation, documents: (conversation.documents ?? []).filter((item) => item.documentId !== documentId) }
    : conversation)
}

export function renameConversation(conversations, conversationId, title) {
  const cleanTitle = title.trim().slice(0, 80)
  if (!cleanTitle) return conversations
  return conversations.map((conversation) => conversation.id === conversationId
    ? { ...conversation, title: cleanTitle, titleIsCustom: true, isDemo: false }
    : conversation)
}

export function deleteConversation(conversations, conversationId) {
  return conversations.filter((conversation) => conversation.id !== conversationId)
}

export function makeConversationTitle(message) {
  const cleanMessage = message.trim().replace(/\s+/g, ' ')
  return cleanMessage.length > 42 ? `${cleanMessage.slice(0, 42).trimEnd()}…` : cleanMessage
}
