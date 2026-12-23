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
const { default: PresentationGeneratorPage } = await vite.ssrLoadModule('/src/pages/PresentationGeneratorPage.jsx')
const { AuthContext } = await vite.ssrLoadModule('/src/context/AuthContext.js')
const { SettingsPreferencesProvider } = await vite.ssrLoadModule('/src/hooks/useSettingsPreferences.js')
after(async () => vite.close())

function render(auth) {
  return renderToStaticMarkup(createElement(AuthContext.Provider, { value: auth }, createElement(
    SettingsPreferencesProvider,
    null,
    createElement(PresentationGeneratorPage, { onNavigate: () => {} }),
  )))
}

test('Presentation Generator waits for session restoration without exposing controls', () => {
  const markup = render({ isLoading: true, isAuthenticated: false, userId: null })
  assert.match(markup, /Restoring your session/)
  assert.doesNotMatch(markup, /Topic or presentation brief|Generate presentation/)
})

test('authenticated guest sees topic and PDF workflows, slide selection, and guest quota state', () => {
  const markup = render({ isLoading: false, isAuthenticated: true, isAnonymous: true, userId: 'guest-user' })
  assert.match(markup, /Presentation Generator/)
  assert.match(markup, /Start with a topic/)
  assert.match(markup, /Use a PDF/)
  assert.match(markup, /Number of slides/)
  assert.match(markup, /Guest AI responses remaining/)
  assert.match(markup, /Your slide preview will appear here/)
})

test('permanent user sees the same generator without guest quota messaging', () => {
  const markup = render({ isLoading: false, isAuthenticated: true, isAnonymous: false, userId: 'permanent-user' })
  assert.match(markup, /Presentation Generator/)
  assert.doesNotMatch(markup, /Guest AI responses remaining/)
})
