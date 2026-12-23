import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import react from '@vitejs/plugin-react'
import { createServer } from 'vite'

const vite = await createServer({ configFile: false, root: process.cwd(), plugins: [react()], server: { middlewareMode: true, hmr: false }, appType: 'custom' })
const { default: CodingAssistantPage } = await vite.ssrLoadModule('/src/pages/CodingAssistantPage.jsx')
const { AuthContext } = await vite.ssrLoadModule('/src/context/AuthContext.js')
const { SettingsPreferencesProvider } = await vite.ssrLoadModule('/src/hooks/useSettingsPreferences.js')
const { default: ChatMarkdown } = await vite.ssrLoadModule('/src/components/chat/ChatMarkdown.jsx')
after(async () => vite.close())

function render(auth) {
  return renderToStaticMarkup(createElement(AuthContext.Provider, { value: auth }, createElement(
    SettingsPreferencesProvider, null, createElement(CodingAssistantPage, { onNavigate: () => {} }),
  )))
}

test('Coding Assistant waits for auth restoration', () => {
  const markup = render({ isLoading: true, isAuthenticated: false, userId: null })
  assert.match(markup, /Restoring your session/)
  assert.doesNotMatch(markup, /Code input|Generate Code/)
})

test('authenticated Coding Assistant exposes four modes and response guidance', () => {
  const markup = render({ isLoading: false, isAuthenticated: true, isAnonymous: false, userId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' })
  for (const label of ['Generate Code', 'Explain Code', 'Debug Code', 'Refactor Code']) assert.match(markup, new RegExp(label))
  assert.match(markup, /aria-label="Code input"/)
  assert.match(markup, /24,000/)
  assert.match(markup, /not executed or tested/)
})

test('coding response renders fenced language blocks with a labeled copy action', () => {
  const markup = renderToStaticMarkup(createElement(ChatMarkdown, {
    content: '```javascript\nconst value = 1\n```', codeActions: true,
  }))
  assert.match(markup, /javascript/)
  assert.match(markup, /aria-label="Copy code"/)
  assert.match(markup, /text-violet-300/)
  assert.match(markup, />const</)
  assert.match(markup, />value</)
  assert.match(markup, />1</)
})
