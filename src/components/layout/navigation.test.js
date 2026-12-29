import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import react from '@vitejs/plugin-react'
import { createServer } from 'vite'

const vite = await createServer({ configFile: false, root: process.cwd(), plugins: [react()], server: { middlewareMode: true, hmr: false }, appType: 'custom' })
const [{ primaryNavigationItems, secondaryNavigationItems }, { default: Sidebar }, { default: MobileNav }] = await Promise.all([
  vite.ssrLoadModule('/src/components/layout/navigation.js'),
  vite.ssrLoadModule('/src/components/layout/Sidebar.jsx'),
  vite.ssrLoadModule('/src/components/layout/MobileNav.jsx'),
])
after(async () => vite.close())

test('primary sidebar navigation has the approved assistant destinations and active state', () => {
  assert.deepEqual(primaryNavigationItems.map(({ label }) => label), [
    'Dashboard', 'AI Assistant', 'My Tasks', 'Study Session', 'Personal Memory', 'PDF Tools', 'Settings',
  ])
  const markup = renderToStaticMarkup(createElement(Sidebar, {
    activePage: 'My Tasks', onNavigate() {}, collapsed: false, onToggle() {}, backendHealth: { status: 'unknown' },
  }))
  assert.match(markup, /aria-label="Main navigation"/)
  assert.match(markup, /aria-current="page"[^>]*class="group relative flex h-11/)
  assert.match(markup, /More tools/)
  for (const label of ['Coding Assistant', 'Presentations', 'Analytics']) assert.match(markup, new RegExp(label))
  assert.doesNotMatch(markup, />Models</)
  assert.doesNotMatch(markup, />Image Studio</)
  assert.match(markup, /Study Session/)
  assert.equal(secondaryNavigationItems.some(({ label }) => label === 'Models'), false)
})

test('mobile quick navigation stays within five controls and exposes the full menu trigger', () => {
  let opened = false
  const markup = renderToStaticMarkup(createElement(MobileNav, {
    activePage: 'AI Assistant', onNavigate() {}, onOpenMenu: () => { opened = true },
  }))
  assert.match(markup, /aria-label="Mobile navigation"/)
  assert.match(markup, /aria-label="AI Assistant"/)
  assert.match(markup, /More/)
  assert.equal((markup.match(/<button/g) ?? []).length, 5)
  assert.equal(opened, false)
  assert.ok(secondaryNavigationItems.length >= 1)
})
