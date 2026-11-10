import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import react from '@vitejs/plugin-react'
import { createServer } from 'vite'
import { navigationItems } from '../components/layout/navigation.js'

const vite = await createServer({
  configFile: false,
  root: process.cwd(),
  plugins: [react()],
  server: { middlewareMode: true, hmr: false },
  appType: 'custom',
})
const [{ default: AuthPage }, { AuthContext, initialAuthState }] = await Promise.all([
  vite.ssrLoadModule('/src/pages/AuthPage.jsx'),
  vite.ssrLoadModule('/src/context/AuthContext.js'),
])

after(async () => vite.close())

function renderPage(authState, initialMode = 'login') {
  return renderToStaticMarkup(createElement(
    AuthContext.Provider,
    { value: { ...initialAuthState, isLoading: false, ...authState, signInAsGuest: async () => ({ error: null }), signOut: async () => ({ success: true }), completePasswordRecovery: async () => ({ success: true }), linkEmailGuest: async () => ({ error: null }), setEmailGuestPassword: async () => ({ error: null }) } },
    createElement(AuthPage, { onNavigate: () => {}, initialMode }),
  ))
}

test('login and signup interface includes labelled fields, password visibility controls, and guest option', () => {
  const markup = renderPage({})

  assert.match(markup, /Welcome to NEXUS/)
  assert.match(markup, /Sign in/)
  assert.match(markup, /Create account/)
  assert.match(markup, /Email address/)
  assert.match(markup, /Show password/)
  assert.match(markup, /Continue with Google/)
  assert.match(markup, /Continue as guest/)
  assert.match(markup, /id="auth-email" type="email"/)
})

test('signup view includes password confirmation and visibility controls', () => {
  const markup = renderPage({}, 'signup')

  assert.match(markup, /Confirm password/)
  assert.match(markup, /Show confirmation password/)
  assert.match(markup, /At least 8 characters/)
})

test('active guest session displays an explicit warning that guest data will not merge', () => {
  const markup = renderPage({
    isAuthenticated: true,
    isAnonymous: true,
    userId: 'guest-user',
    user: { id: 'guest-user', is_anonymous: true },
  })

  assert.match(markup, /You’re using a guest session/)
  assert.match(markup, /Switching to an account will not merge guest data/)
  assert.match(markup, /Continue with Google/)
  assert.match(markup, /Link Google to Guest Account/)
})

test('permanent account view uses real account data and offers supported account actions', () => {
  const markup = renderPage({
    isAuthenticated: true,
    isAnonymous: false,
    user: { id: 'account-id', email: 'person@example.com', app_metadata: { provider: 'email', providers: ['email'] } },
  })

  assert.match(markup, /Account details/)
  assert.match(markup, /Email\/password account/)
  assert.match(markup, /account-id/)
  assert.match(markup, /person@example\.com/)
  assert.match(markup, /Send password reset email/)
  assert.match(markup, /Account deletion:.*unavailable/)
  assert.match(markup, /Data export:.*unavailable/)
  assert.match(markup, /Sign out/)
  assert.match(markup, /Return to workspace/)
  assert.doesNotMatch(markup, /Confirm password/)
  assert.doesNotMatch(markup, /Link Google to Guest Account/)
  assert.doesNotMatch(markup, /Alex Morgan|alex\.morgan@nexus\.ai/)
})

test('Google-only accounts do not show email password reset', () => {
  const markup = renderPage({ isAuthenticated: true, isAnonymous: false, user: {
    id: 'google-id', email: 'google@example.com', app_metadata: { provider: 'google', providers: ['google'] },
  } })
  assert.match(markup, /Google account/)
  assert.match(markup, /Password reset is unavailable for this identity type/)
  assert.doesNotMatch(markup, /Send password reset email/)
})

test('password reset stays unavailable when anonymous status is not explicitly verified', () => {
  const markup = renderPage({ isAuthenticated: true, isAnonymous: null, user: {
    id: 'unknown-status-id', email: 'person@example.com', app_metadata: { provider: 'email', providers: ['email'] },
  } })
  assert.match(markup, /Password reset is unavailable for this identity type/)
  assert.doesNotMatch(markup, /Send password reset email/)
})

test('password recovery callback exposes only the transient new-password form', () => {
  const markup = renderPage({
    isAuthenticated: true,
    isAnonymous: false,
    isPasswordRecovery: true,
    session: { user: { id: 'recovery-id' } },
    user: { id: 'recovery-id', email: 'recover@example.com', app_metadata: { provider: 'email' } },
  })
  assert.match(markup, /Choose a new password/)
  assert.match(markup, /recovery-new-password/)
  assert.match(markup, /recovery-confirm-password/)
  assert.match(markup, /password stays only in this form/)
  assert.doesNotMatch(markup, /Alex Morgan|Send password reset email/)
})

test('Account page is included in the existing application navigation', () => {
  assert.ok(navigationItems.some(({ label }) => label === 'Account'))
})

test('guest account shows a separate email identity conversion form', () => {
  const markup = renderPage({
    isAuthenticated: true,
    isAnonymous: true,
    userId: 'guest-user',
    user: { id: 'guest-user', is_anonymous: true },
  })
  assert.match(markup, /Add email and password/)
  assert.match(markup, /Guest session/)
  assert.match(markup, /Sign out/)
  assert.match(markup, /Account deletion and complete data export are not supported/)
  assert.doesNotMatch(markup, /Send password reset email/)
  assert.match(markup, /guest-link-email/)
  assert.match(markup, /Verify email/)
  assert.match(markup, /Link Google to Guest Account/)
})

test('verified guest email shows password setup and does not expose normal sign up as conversion', () => {
  const markup = renderPage({
    isAuthenticated: true,
    isAnonymous: false,
    userId: 'same-guest-id',
    user: { id: 'same-guest-id', is_anonymous: false, email: 'guest@example.com' },
    emailGuestLinkResult: { success: true, verified: true, email: 'guest@example.com' },
  })
  assert.match(markup, /Email verified/)
  assert.match(markup, /Set a password/)
  assert.match(markup, /guest-new-password/)
  assert.doesNotMatch(markup, /Link Google to Guest Account/)
})
