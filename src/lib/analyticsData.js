import { getImageHistory } from './api.js'
import { loadChatStateResult } from './chatStorage.js'
import { countUserDocuments } from './documentStorage.js'

const DAY_MS = 24 * 60 * 60 * 1000
const IMAGE_HISTORY_PAGE_SIZE = 100

const parseTimestamp = (value) => {
  if (typeof value !== 'string' || !value.trim()) return null
  const time = Date.parse(value)
  return Number.isFinite(time) ? time : null
}

function validImagePage(page) {
  return page
    && Array.isArray(page.items)
    && Number.isInteger(page.total)
    && page.total >= 0
}

/** Load only image metadata from the authenticated, owner-scoped history API. */
export async function loadUserImageAnalytics({
  getPage = getImageHistory,
  now = new Date(),
  signal,
} = {}) {
  const firstPage = await getPage({ limit: IMAGE_HISTORY_PAGE_SIZE, offset: 0, signal })
  if (!validImagePage(firstPage)) throw new Error('Image history returned invalid analytics data.')

  const cutoff = now.getTime() - 90 * DAY_MS
  const trendImages = []
  const recentImages = []
  let page = firstPage
  let offset = 0

  while (true) {
    for (const image of page.items) {
      const createdAt = parseTimestamp(image?.created_at)
      if (createdAt !== null && createdAt >= cutoff && createdAt <= now.getTime()) {
        trendImages.push({ imageId: image.image_id, prompt: image.prompt, createdAt })
        recentImages.push({ imageId: image.image_id, prompt: image.prompt, createdAt })
      }
    }
    if (!page.items.length) {
      if (offset < firstPage.total) throw new Error('Image history pagination ended before all records were read.')
      break
    }
    if (offset + page.items.length >= firstPage.total) break

    // The API returns newest-first. Once a complete page is older than the
    // 90-day trend window, older pages cannot add useful trend points.
    const pageTimes = page.items.map((image) => parseTimestamp(image?.created_at))
    if (pageTimes.length && pageTimes.every((time) => time !== null && time < cutoff)) break

    offset += page.items.length
    page = await getPage({ limit: IMAGE_HISTORY_PAGE_SIZE, offset, signal })
    if (!validImagePage(page)) throw new Error('Image history returned invalid analytics data.')
  }

  return {
    total: firstPage.total,
    trendImages,
    recentImages: recentImages.sort((a, b) => b.createdAt - a.createdAt).slice(0, 8),
  }
}

/** Fetch each data source with the active verified UUID; keep failures distinct. */
export async function loadUserAnalytics(userId, {
  getChat = loadChatStateResult,
  getDocuments = countUserDocuments,
  getImages = loadUserImageAnalytics,
  signal,
} = {}) {
  let chatResult
  try {
    chatResult = getChat(userId)
  } catch {
    chatResult = { state: null, error: 'Saved chat history is unavailable from browser storage.' }
  }
  const [documentsResult, imagesResult] = await Promise.allSettled([
    Promise.resolve().then(() => getDocuments(userId)),
    Promise.resolve().then(() => getImages({ signal })),
  ])
  return {
    chatState: chatResult?.state ?? null,
    chatError: chatResult?.error ?? null,
    documentCount: documentsResult.status === 'fulfilled' ? documentsResult.value : null,
    documentError: documentsResult.status === 'rejected' ? 'PDF counts are unavailable from browser storage.' : null,
    imageAnalytics: imagesResult.status === 'fulfilled' ? imagesResult.value : null,
    imageError: imagesResult.status === 'rejected' ? 'Image history is unavailable right now.' : null,
  }
}

export function summarizeChatHistory(chatState) {
  const allConversations = Array.isArray(chatState?.conversations)
    ? chatState.conversations.filter((conversation) => conversation && conversation.isDemo !== true)
    : []
  let successfulResponses = 0
  let successfulUserMessages = 0
  const conversations = allConversations.filter((conversation) => {
    const messages = Array.isArray(conversation.messages) ? conversation.messages : []
    let pendingUsers = 0
    let hasSuccessfulResponse = false
    for (const message of messages) {
      if (message?.isDemo === true) continue
      const validText = typeof message?.content === 'string' && message.content.trim()
      if (message?.role === 'user' && !message.isError && validText) {
        pendingUsers += 1
      } else if (message?.role === 'assistant' && !message.isError && validText) {
        successfulResponses += 1
        hasSuccessfulResponse = true
        if (pendingUsers > 0) {
          successfulUserMessages += pendingUsers
          pendingUsers = 0
        }
      } else if (message?.role === 'assistant' && message.isError) {
        pendingUsers = 0
      }
    }
    return hasSuccessfulResponse
  })
  return {
    conversationCount: conversations.length,
    successfulResponseCount: successfulResponses,
    messageCount: successfulResponses + successfulUserMessages,
    conversations,
  }
}

export function getImageActivityTrend(images, rangeDays, now = new Date()) {
  const days = Number.isInteger(rangeDays) && rangeDays > 0 ? rangeDays : 7
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
  const start = today.getTime() - (days - 1) * DAY_MS
  const counts = Array.from({ length: days }, () => 0)
  let datedInRange = 0
  let undated = 0

  for (const image of Array.isArray(images) ? images : []) {
    const timestamp = typeof image.createdAt === 'number' ? image.createdAt : parseTimestamp(image.created_at)
    if (timestamp === null) {
      undated += 1
      continue
    }
    const dayIndex = Math.floor((Date.UTC(
      new Date(timestamp).getUTCFullYear(),
      new Date(timestamp).getUTCMonth(),
      new Date(timestamp).getUTCDate(),
    ) - start) / DAY_MS)
    if (dayIndex >= 0 && dayIndex < days) {
      counts[dayIndex] += 1
      datedInRange += 1
    }
  }

  return {
    counts,
    labels: counts.map((_count, index) => {
      const date = new Date(start + index * DAY_MS)
      return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' })
    }),
    datedInRange,
    undated,
    rangeDays: days,
  }
}
