import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import react from '@vitejs/plugin-react'
import { createServer } from 'vite'

const vite = await createServer({
  configFile: false,
  root: process.cwd(),
  plugins: [react()],
  server: { middlewareMode: true, hmr: false },
  appType: 'custom',
})
const { default: ChatPage } = await vite.ssrLoadModule('/src/components/chat/ChatPage.jsx')
const { default: GuestChatQuotaGate } = await vite.ssrLoadModule('/src/components/chat/GuestChatQuotaGate.jsx')
const { default: ChatComposer } = await vite.ssrLoadModule('/src/components/chat/ChatComposer.jsx')
const { AuthContext } = await vite.ssrLoadModule('/src/context/AuthContext.js')
const { SettingsPreferencesProvider } = await vite.ssrLoadModule('/src/hooks/useSettingsPreferences.js')

after(async () => vite.close())

class MemoryStorage {
  values = new Map()
  reads = []
  getItem(key) { this.reads.push(key); return this.values.get(key) ?? null }
  setItem(key, value) { this.values.set(key, value) }
  removeItem(key) { this.values.delete(key) }
}

const renderChat = (auth) => renderToStaticMarkup(createElement(
  AuthContext.Provider,
  { value: auth },
  createElement(SettingsPreferencesProvider, null, createElement(ChatPage)),
))

test('auth loading gates chat rendering before browser history is read', () => {
  const storage = new MemoryStorage()
  storage.setItem('nexus-chat-history-v1', 'legacy-other-account-secret')
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage })
  let markup
  try {
    markup = renderChat({ isLoading: true, isAuthenticated: false, userId: null })
  } finally {
    if (original) Object.defineProperty(globalThis, 'localStorage', original)
    else delete globalThis.localStorage
  }

  assert.match(markup, /Restoring your NEXUS session/)
  assert.doesNotMatch(markup, /legacy-other-account-secret/)
  assert.deepEqual(storage.reads, [])
})

test('switching authenticated UUIDs renders only the selected user chat namespace', () => {
  const storage = new MemoryStorage()
  const userA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const userB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  const makeSaved = (id, title, content) => JSON.stringify({
    version: 1,
    activeId: id,
    conversations: [{
      id, title, updated: 'Now', messages: [{ id: `${id}-message`, role: 'user', content }],
    }],
  })
  storage.setItem(`nexus-chat-history-v1:${userA}`, makeSaved('a-chat', 'User A history', 'User A secret'))
  storage.setItem(`nexus-chat-history-v1:${userB}`, makeSaved('b-chat', 'User B history', 'User B secret'))
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage })
  try {
    const markupA = renderChat({ isLoading: false, isAuthenticated: true, userId: userA })
    const markupB = renderChat({ isLoading: false, isAuthenticated: true, userId: userB })
    assert.match(markupA, /User A secret/)
    assert.doesNotMatch(markupA, /User B secret/)
    assert.match(markupB, /User B secret/)
    assert.doesNotMatch(markupB, /User A secret/)
  } finally {
    if (original) Object.defineProperty(globalThis, 'localStorage', original)
    else delete globalThis.localStorage
  }
})

test('chat keeps the model selector quiet in a closed-by-default side rail and never hardcodes Gemini', () => {
  const markup = renderChat({ isLoading: false, isAuthenticated: true, userId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' })
  // Phase A cleanup: model rail is closed by default so chat gets the space;
  // the header chip toggles it open, where the labelled selector lives.
  assert.match(markup, /aria-label="Toggle model panel"/)
  assert.doesNotMatch(markup, /aria-label="Chat model"/)
  assert.doesNotMatch(markup, /NEXUS assistant[^<]*Gemini|Gemini responses may not always be accurate/)
})

test('guest quota gate provides a clear account-creation action without exposing identity', () => {
  const markup = renderToStaticMarkup(createElement(GuestChatQuotaGate, {
    limit: 10,
    onNavigate: () => {},
  }))

  assert.match(markup, /Your 10 guest messages are used/)
  assert.match(markup, /Create an account or sign in to keep chatting/)
  assert.match(markup, /Sign in or create an account/)
  assert.match(markup, /aria-labelledby="guest-chat-quota-title"/)
})

test('PDF composer shows OCR status, active document context, summary action and actionable errors', () => {
  const markup = renderToStaticMarkup(createElement(ChatComposer, {
    onSend: () => {},
    onSummarize: () => {},
    documents: [{
      documentId: 'document-1', filename: 'scanned.pdf', pageCount: 4,
      characterCount: 200, ocrPageCount: 2, unavailable: false,
    }],
    uploadProgress: { filename: 'pending.pdf', percent: 100 },
    uploadError: 'OCR is not installed on this server.',
  }))

  assert.match(markup, /scanned\.pdf/)
  assert.match(markup, /OCR · 2 pages/)
  assert.match(markup, /Relevant passages from these PDFs are included with each message/)
  assert.match(markup, /Summarize PDFs/)
  assert.match(markup, /Extracting text and checking scanned pages/)
  assert.match(markup, /role="alert"/)
})
