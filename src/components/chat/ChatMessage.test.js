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
const { default: ChatMessage } = await vite.ssrLoadModule('/src/components/chat/ChatMessage.jsx')

after(async () => vite.close())

test('decorative SVG icons do not leak the text "svg" into the visible message', () => {
  const markup = renderToStaticMarkup(createElement(ChatMessage, {
    message: { id: 'assistant-1', role: 'assistant', content: 'Hello from NEXUS.' },
  }))
  const visibleText = markup
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')

  assert.match(visibleText, /Hello from NEXUS\./)
  assert.doesNotMatch(visibleText, /\bsvg\b/i)
})

test('assistant Markdown is rendered as elements after message text reaches ChatMessage', () => {
  const markup = renderToStaticMarkup(createElement(ChatMessage, {
    message: { id: 'assistant-2', role: 'assistant', content: 'Use \\*\\*bold\\*\\* and:\n\\* one\n\\* two' },
  }))

  assert.match(markup, /<strong[^>]*>bold<\/strong>/)
  assert.match(markup, /<ul[^>]*>[\s\S]*<li[^>]*>one<\/li>[\s\S]*<li[^>]*>two<\/li>[\s\S]*<\/ul>/)
  assert.doesNotMatch(markup, /\\\*\\\*bold\\\*\\\*/)
})
