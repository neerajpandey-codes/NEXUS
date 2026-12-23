import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import react from '@vitejs/plugin-react'
import { createServer } from 'vite'

const vite = await createServer({
  configFile: false, root: process.cwd(), plugins: [react()],
  server: { middlewareMode: true, hmr: false }, appType: 'custom',
})
const [{ default: ModelsPage }, { AuthContext, initialAuthState }, { SettingsPreferencesProvider }] = await Promise.all([
  vite.ssrLoadModule('/src/pages/ModelsPage.jsx'),
  vite.ssrLoadModule('/src/context/AuthContext.js'),
  vite.ssrLoadModule('/src/hooks/useSettingsPreferences.js'),
])
after(async () => vite.close())

function render(authState = {}) {
  return renderToStaticMarkup(createElement(
    AuthContext.Provider,
    { value: { ...initialAuthState, isLoading: false, ...authState } },
    createElement(SettingsPreferencesProvider, null, createElement(ModelsPage)),
  ))
}

test('Models page reports registry loading and requires a session before reading models', () => {
  const loading = renderToStaticMarkup(createElement(
    AuthContext.Provider,
    { value: initialAuthState },
    createElement(SettingsPreferencesProvider, null, createElement(ModelsPage)),
  ))
  assert.match(loading, /Loading your server model registry/)
  const signedOut = render()
  assert.match(signedOut, /Sign in or continue as a guest to view configured models/)
  assert.doesNotMatch(signedOut, /GPT-4o|Claude|DALL|Illustrative catalog/)
})

test('Models page does not advertise static catalog entries or claim live availability', () => {
  const markup = render({ isAuthenticated: true, userId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', isAnonymous: true })
  assert.match(markup, /Loading your server model registry/)
  assert.match(markup, /Only server-configured models can be selected/)
  assert.doesNotMatch(markup, /GPT-4o|Claude|DALL|Online|Healthy|Available models connected/)
})
