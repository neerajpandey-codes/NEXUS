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
const [{ default: ModelsPage }, { AuthContext, initialAuthState }] = await Promise.all([
  vite.ssrLoadModule('/src/pages/ModelsPage.jsx'),
  vite.ssrLoadModule('/src/context/AuthContext.js'),
])

after(async () => vite.close())

function render(authState = {}) {
  return renderToStaticMarkup(createElement(
    AuthContext.Provider,
    { value: { ...initialAuthState, isLoading: false, ...authState } },
    createElement(ModelsPage),
  ))
}

test('Models page reports loading and requires a session before reading server configuration', () => {
  const loading = renderToStaticMarkup(createElement(
    AuthContext.Provider,
    { value: initialAuthState },
    createElement(ModelsPage),
  ))
  assert.match(loading, /Loading the configured chat model/)

  const signedOut = render()
  assert.match(signedOut, /Sign in or continue as a guest/)
  assert.match(signedOut, /Illustrative · not configured/)
})

test('unsupported catalog entries have no selection control or backend-active claim', () => {
  const markup = render({
    isAuthenticated: true,
    userId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    isAnonymous: true,
  })

  assert.match(markup, /configured for NEXUS chat/)
  assert.match(markup, /Loading the configured chat model/)
  assert.match(markup, /Illustrative catalog — selection does not change backend configuration/)
  assert.doesNotMatch(markup, /Select model|Selected model|Available|models connected|avg\./)
  assert.doesNotMatch(markup, /nexus-selected-model/)
})
