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
  const sources = normalizeSources(message.sources)
  if (sources.length) normalized.sources = sources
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
