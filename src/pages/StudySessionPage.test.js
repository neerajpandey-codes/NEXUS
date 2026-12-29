import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import react from '@vitejs/plugin-react'
import { createServer } from 'vite'

const vite = await createServer({ configFile: false, root: process.cwd(), plugins: [react()], server: { middlewareMode: true, hmr: false }, appType: 'custom' })
const [{ default: StudySessionPage }, { AuthContext, initialAuthState }] = await Promise.all([
  vite.ssrLoadModule('/src/pages/StudySessionPage.jsx'),
  vite.ssrLoadModule('/src/context/AuthContext.js'),
])
after(async () => vite.close())

function render(auth = {}, props = {}) {
  return renderToStaticMarkup(createElement(AuthContext.Provider, {
    value: { ...initialAuthState, isLoading: false, ...auth },
  }, createElement(StudySessionPage, { onNavigate() {}, ...props })))
}

test('Study Session page offers topic, task and duration setup to signed-in users', () => {
  const markup = render({
    isAuthenticated: true, isAnonymous: false,
    userId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  })
  assert.match(markup, /Study Session/)
  assert.match(markup, /What do you want to study\?/)
  assert.match(markup, /Physics chapter 5, Laws of Motion/)
  assert.match(markup, /Start from a task/)
  assert.match(markup, /25 min/)
  assert.match(markup, /Build my study pack/)
  assert.match(markup, /Nothing is saved to your tasks or memory without your confirmation/)
  assert.doesNotMatch(markup, /Image Studio/)
})

test('Study Session page asks signed-out visitors to sign in first', () => {
  const markup = render({ isAuthenticated: false })
  assert.match(markup, /Sign in or continue as a guest/)
  assert.doesNotMatch(markup, /Build my study pack/)
})

test('starting from a task pre-fills its title as the topic', () => {
  const markup = render(
    { isAuthenticated: true, userId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
    { initialTask: { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', title: 'Revise recursion' } },
  )
  assert.match(markup, /Revise recursion/)
})
