import { loadChatStateResult } from './chatStorage.js'
import { summarizeChatHistory } from './analyticsData.js'

function newRequestId() {
  return globalThis.crypto?.randomUUID?.()
    ?? `dashboard-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

export function openDashboardPrompt(prompt, { navigate, setLaunchRequest, ownerUserId, createId = newRequestId }) {
  const value = typeof prompt === 'string' ? prompt.trim() : ''
  if (!value || typeof ownerUserId !== 'string') return false
  setLaunchRequest({ id: createId(), prompt: value, ownerUserId })
  navigate('AI Assistant')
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

  return orderedConversations.flatMap((conversation) => {
    const successfulUsers = new Set()
    let pendingUsers = []
    for (const message of (Array.isArray(conversation.messages) ? conversation.messages : [])) {
      if (message?.isDemo === true) continue
      if (message?.role === 'user' && !message.isError && typeof message.content === 'string' && message.content.trim()) {
        pendingUsers.push(message)
      } else if (message?.role === 'assistant' && !message.isError && typeof message.content === 'string' && message.content.trim()) {
        pendingUsers.forEach((userMessage) => successfulUsers.add(userMessage.id))
        pendingUsers = []
      } else if (message?.role === 'assistant' && message.isError) {
        pendingUsers = []
      }
    }
    return (Array.isArray(conversation.messages) ? [...conversation.messages].reverse() : [])
      .filter((message) => message?.role === 'user' && successfulUsers.has(message.id))
      .map((message) => ({
        id: message.id,
        prompt: message.content,
        conversationId: conversation.id,
        conversationTitle: conversation.title,
      }))
  }).slice(0, limit)
}

export function getDashboardMetrics(chatState) {
  const summary = summarizeChatHistory(chatState)

  return [
    { label: 'Conversations', value: summary.conversationCount, detail: 'with a successful AI response', tone: 'purple', icon: 'conversations' },
    { label: 'Successful chat messages', value: summary.messageCount, detail: 'user and assistant messages in completed turns', tone: 'cyan', icon: 'prompts' },
  ]
}
