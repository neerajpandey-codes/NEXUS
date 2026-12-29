import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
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
const [{ default: Topbar }, { AuthContext }, { navigationItems }] = await Promise.all([
  vite.ssrLoadModule('/src/components/layout/Topbar.jsx'),
  vite.ssrLoadModule('/src/context/AuthContext.js'),
  vite.ssrLoadModule('/src/components/layout/navigation.js'),
])
after(async () => vite.close())

test('topbar compacts nonessential chrome at phone widths while keeping status accessible', () => {
  const markup = renderToStaticMarkup(createElement(
    AuthContext.Provider,
    { value: { user: null, isAnonymous: false, isAuthenticated: false, isLoading: false } },
    createElement(Topbar, {
      activePage: 'PDF Tools',
      onToggleSidebar() {},
      onNavigate() {},
      mobileMenuOpen: false,
      backendHealth: { status: 'connected' },
    }),
  ))

  assert.match(markup, /px-3 backdrop-blur-xl sm:gap-4 sm:px-6/)
  assert.match(markup, /hidden max-w-\[4\.25rem\] truncate sm:inline/)
  assert.match(markup, /aria-label="Backend connected"/)
  assert.match(markup, /aria-label="Notifications"[^>]*h-10 w-10/)
  assert.match(markup, /PDF Tools/)
})

test('global page sizing does not enforce a wider minimum than a narrow viewport', async () => {
  const stylesheet = await readFile(new URL('../../index.css', import.meta.url), 'utf8')
  assert.match(stylesheet, /body\s*\{\s*min-width:\s*0;/)
})

test('primary navigation reflects the personal assistant structure while secondary tools remain available', () => {
  const labels = navigationItems.map(({ label }) => label)
  assert.equal(labels.includes('Research Assistant'), false)
  assert.equal(labels.includes('Multi-Agent Workspace'), false)
  for (const retained of ['Dashboard', 'AI Assistant', 'My Tasks', 'Study Session', 'Personal Memory', 'PDF Tools', 'Settings', 'Coding Assistant', 'Presentations', 'Analytics', 'Account']) {
    assert.equal(labels.includes(retained), true)
  }
  assert.equal(labels.includes('AI Chat'), false)
  assert.equal(labels.includes('Image Studio'), false)
  assert.equal(labels.includes('Models'), false)
})
