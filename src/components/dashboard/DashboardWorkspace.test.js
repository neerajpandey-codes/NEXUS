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
const { default: DashboardHero } = await vite.ssrLoadModule('/src/components/dashboard/DashboardHero.jsx')
const { default: DashboardOverview } = await vite.ssrLoadModule('/src/components/dashboard/DashboardOverview.jsx')
const { default: RecentPrompts } = await vite.ssrLoadModule('/src/components/dashboard/RecentPrompts.jsx')
const { default: ModelStatusCard } = await vite.ssrLoadModule('/src/components/dashboard/ModelStatusCard.jsx')
const { AuthContext } = await vite.ssrLoadModule('/src/context/AuthContext.js')

after(async () => vite.close())

test('Dashboard prompt UI has no canned response or simulated-response claim', () => {
  const auth = { isLoading: false, isAuthenticated: true, userId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }
  const markup = renderToStaticMarkup(createElement(
    AuthContext.Provider,
    { value: auth },
    createElement(DashboardHero, { onNavigate: () => {}, onPromptLaunch: () => {} }),
  ))

  assert.match(markup, /Opens your NEXUS AI Assistant/)
  assert.match(markup, /Your day, organised/)
  assert.match(markup, /Loading your tasks/)
  assert.doesNotMatch(markup, /responses are simulated|useful starting point|Thinking|Responded/)
})

test('Dashboard activity provides loading, unauthenticated and empty states', () => {
  const loading = renderToStaticMarkup(createElement(RecentPrompts, { loading: true, prompts: [] }))
  const signedOut = renderToStaticMarkup(createElement(RecentPrompts, { hasUser: false, prompts: [] }))
  const empty = renderToStaticMarkup(createElement(RecentPrompts, { hasUser: true, prompts: [], onNavigate: () => {} }))

  assert.match(loading, /Loading your saved activity/)
  assert.match(signedOut, /Sign in or continue as a guest/)
  assert.match(empty, /No saved prompts yet/)
  assert.match(empty, /Start your first chat/)
})

test('Dashboard replaces sample activity with real image-generation trends and user-specific metrics', () => {
  const markup = renderToStaticMarkup(createElement(DashboardOverview, {
    userId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    authLoading: false,
    onNavigate: () => {},
  }))

  assert.match(markup, /Image generations over time/)
  assert.match(markup, /Same user-scoped sources as Analytics/)
  assert.match(markup, /PDF documents stored/)
  assert.match(markup, /Successful chat messages/)
  assert.doesNotMatch(markup, /Demo data|Illustrative sample values/)
  assert.doesNotMatch(markup, /36\.5h|92\.4%|All online|engagement score/)
})

test('Provider panel does not imply healthy or live provider status before a server response', () => {
  const markup = renderToStaticMarkup(createElement(ModelStatusCard, { onNavigate: () => {}, authenticated: false }))

  assert.match(markup, /No live checks/)
  assert.match(markup, /Sign in or continue as a guest to view server configuration/)
  assert.doesNotMatch(markup, /All systems normal|Online|Healthy/)
})
