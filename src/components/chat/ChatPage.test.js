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
