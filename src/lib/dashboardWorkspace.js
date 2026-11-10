import { loadChatStateResult } from './chatStorage.js'

function newRequestId() {
  return globalThis.crypto?.randomUUID?.()
    ?? `dashboard-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

export function openDashboardPrompt(prompt, { navigate, setLaunchRequest, ownerUserId, createId = newRequestId }) {
  const value = typeof prompt === 'string' ? prompt.trim() : ''
  if (!value || typeof ownerUserId !== 'string') return false
  setLaunchRequest({ id: createId(), prompt: value, ownerUserId })
  navigate('AI Chat')
  return true
}

export function dispatchDashboardPrompt(launchRequest, submitPrompt) {
  if (typeof launchRequest?.prompt !== 'string' || !launchRequest.prompt.trim()) return false
  submitPrompt(launchRequest.prompt)
  return true
}

export function getDashboardChatState(userId) {
  if (!userId) return { state: null, error: null }
  return loadChatStateResult(userId)
}

export function getRecentUserPrompts(chatState, limit = 5) {
  if (!Array.isArray(chatState?.conversations)) return []
  const orderedConversations = [...chatState.conversations]
  const activeIndex = orderedConversations.findIndex((item) => item.id === chatState.activeId)
  if (activeIndex > 0) {
    orderedConversations.unshift(orderedConversations.splice(activeIndex, 1)[0])
  }

  return orderedConversations.flatMap((conversation) => (
    (Array.isArray(conversation.messages) ? [...conversation.messages].reverse() : [])
      .filter((message) => message?.role === 'user' && !message.isDemo && !message.isError)
      .map((message) => ({
        id: message.id,
        prompt: message.content,
        conversationId: conversation.id,
        conversationTitle: conversation.title,
      }))
  )).slice(0, limit)
}

export function getDashboardMetrics(chatState) {
  const conversations = Array.isArray(chatState?.conversations) ? chatState.conversations : []
  const prompts = conversations.flatMap((conversation) => (
    Array.isArray(conversation.messages) ? conversation.messages : []
  )).filter((message) => message?.role === 'user' && !message.isDemo && !message.isError)
  const citations = conversations.flatMap((conversation) => (
    Array.isArray(conversation.messages) ? conversation.messages : []
  )).filter((message) => message?.role === 'assistant' && Array.isArray(message.sources) && message.sources.length > 0)

  return [
    { label: 'Saved prompts', value: prompts.length, detail: 'from your chat history', tone: 'cyan', icon: 'prompts' },
    { label: 'Conversations', value: conversations.filter((item) => item.messages?.some((message) => message.role === 'user' && !message.isDemo)).length, detail: 'in this account', tone: 'purple', icon: 'conversations' },
    { label: 'PDF attachments', value: conversations.reduce((total, item) => total + (Array.isArray(item.documents) ? item.documents.length : 0), 0), detail: 'saved with conversations', tone: 'blue', icon: 'documents' },
    { label: 'Cited responses', value: citations.length, detail: 'with saved web sources', tone: 'green', icon: 'citations' },
  ]
}
