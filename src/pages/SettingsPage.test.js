import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import react from '@vitejs/plugin-react'
import { createServer } from 'vite'

const vite = await createServer({ configFile: false, root: process.cwd(), plugins: [react()], server: { middlewareMode: true, hmr: false }, appType: 'custom' })
const [{ default: SettingsPage }, { AuthContext, initialAuthState }, { SettingsPreferencesProvider }] = await Promise.all([
  vite.ssrLoadModule('/src/pages/SettingsPage.jsx'),
  vite.ssrLoadModule('/src/context/AuthContext.js'),
  vite.ssrLoadModule('/src/hooks/useSettingsPreferences.js'),
])
after(async () => vite.close())

function render(auth) {
  return renderToStaticMarkup(createElement(AuthContext.Provider, { value: { ...initialAuthState, isLoading: false, ...auth } },
    createElement(SettingsPreferencesProvider, null, createElement(SettingsPage, { onNavigate: () => {} }))))
}

test('Settings shows real account data, working profile-name editor, and unavailable notification delivery', () => {
  const markup = render({
    isAuthenticated: true,
    userId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    isAnonymous: false,
    user: { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', email: 'real@example.com', app_metadata: { provider: 'google' } },
  })
  assert.match(markup, /real@example\.com/)
  assert.match(markup, /Google account/)
  assert.match(markup, /Edit profile name/)
  assert.match(markup, /Save profile name/)
  assert.doesNotMatch(markup, /No saved information yet|Add information you choose to keep/)
  assert.match(markup, /Task reminders/)
  assert.match(markup, /Reminder lead time/)
  assert.match(markup, /Push notifications \(closed tab\)/)
  assert.match(markup, /delivery is not guaranteed/)
  assert.match(markup, /free-tier staging/)
  assert.doesNotMatch(markup, /no push service/)
  assert.doesNotMatch(markup, /Alex Morgan|alex\.morgan@nexus\.ai|Saved notification preferences; delivery is not configured/)
})

test('Settings account section handles auth loading and missing account data', () => {
  const loading = renderToStaticMarkup(createElement(AuthContext.Provider, { value: initialAuthState },
    createElement(SettingsPreferencesProvider, null, createElement(SettingsPage))))
  assert.match(loading, /Loading your account/)
  const signedOut = render({})
  assert.match(signedOut, /Sign in or continue as a guest to view account details/)
})
