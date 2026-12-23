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
const [{ default: AnalyticsPage }, { AuthContext, initialAuthState }] = await Promise.all([
  vite.ssrLoadModule('/src/pages/AnalyticsPage.jsx'),
  vite.ssrLoadModule('/src/context/AuthContext.js'),
])

after(async () => vite.close())

function render(auth = {}) {
  return renderToStaticMarkup(createElement(
    AuthContext.Provider,
    { value: { ...initialAuthState, isLoading: false, ...auth } },
    createElement(AnalyticsPage),
  ))
}

test('Analytics page gates personal metrics while auth restores and when no account is active', () => {
  const loading = renderToStaticMarkup(createElement(
    AuthContext.Provider,
    { value: initialAuthState },
    createElement(AnalyticsPage),
  ))
  assert.match(loading, /Loading…/)
  const signedOut = render()
  assert.match(signedOut, /Sign in required for personal metrics/)
  assert.match(signedOut, /Sign in or continue as a guest to view your activity/)
  assert.match(signedOut, /Token usage, costs, latency, provider share, and request reliability are unavailable/)
})

test('Analytics UI exposes actual data sources and no fabricated usage claims', () => {
  const markup = render({ isAuthenticated: true, isAnonymous: true, userId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' })
  assert.match(markup, /Total conversations/)
  assert.match(markup, /Successful chat messages/)
  assert.match(markup, /Image generations/)
  assert.match(markup, /PDF documents stored/)
  assert.match(markup, /Browser-local, user-scoped chat history/)
  assert.match(markup, /Browser IndexedDB records for this account/)
  assert.match(markup, /Server-side image history for this account/)
  assert.match(markup, /Loading your saved activity/)
  assert.doesNotMatch(markup, /99\.8%|36\.5h|428 ms|2,481|Estimated savings|Model usage/)
})
