import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import react from '@vitejs/plugin-react'
import { createServer } from 'vite'

const vite = await createServer({ configFile: false, root: process.cwd(), plugins: [react()], server: { middlewareMode: true, hmr: false }, appType: 'custom' })
const [{ default: TasksPage }, { default: PersonalMemoryPage }, { default: PdfToolsPage }, { AuthContext, initialAuthState }] = await Promise.all([
  vite.ssrLoadModule('/src/pages/TasksPage.jsx'),
  vite.ssrLoadModule('/src/pages/PersonalMemoryPage.jsx'),
  vite.ssrLoadModule('/src/pages/PdfToolsPage.jsx'),
  vite.ssrLoadModule('/src/context/AuthContext.js'),
])
after(async () => vite.close())

function render(Page, auth = {}) {
  return renderToStaticMarkup(createElement(AuthContext.Provider, {
    value: { ...initialAuthState, isLoading: false, ...auth },
  }, createElement(Page, { onNavigate() {} })))
}

test('My Tasks page reuses the authenticated CRUD task agenda and loading state', () => {
  const markup = render(TasksPage, {
    isAuthenticated: true, isAnonymous: true, userId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  })
  assert.match(markup, /My Tasks/)
  assert.match(markup, /Loading your tasks/)
  assert.doesNotMatch(markup, /No tasks yet/)
})

test('Personal Memory page reuses explicit private memory management', () => {
  const markup = render(PersonalMemoryPage, {
    isAuthenticated: true, isAnonymous: false, userId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  })
  assert.match(markup, /Personal Memory/)
  assert.match(markup, /Loading saved information/)
  assert.match(markup, /does not automatically infer or save personal information/)
})

test('PDF Tools directs users to existing conversation-scoped PDF processing', () => {
  const markup = render(PdfToolsPage, { isAuthenticated: true, userId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' })
  assert.match(markup, /PDF Tools/)
  assert.match(markup, /conversation-scoped/)
  assert.match(markup, /Open AI Assistant/)
  assert.doesNotMatch(markup, /upload another copy|separate document database/i)
})
