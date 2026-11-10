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
const { default: PromptEnhanceControl } = await vite.ssrLoadModule('/src/components/images/PromptEnhanceControl.jsx')
after(async () => vite.close())

const renderControl = (overrides = {}) => renderToStaticMarkup(createElement(PromptEnhanceControl, {
  isEnhancing: false,
  disabled: false,
  canRestore: false,
  feedback: '',
  error: '',
  onEnhance: () => {},
  onRestore: () => {},
  ...overrides,
}))

test('enhancement loading state disables the action and reports progress', () => {
  const markup = renderControl({ isEnhancing: true })

  assert.match(markup, /Enhancing\.\.\./)
  assert.match(markup, /<button[^>]*disabled=""[^>]*>.*Enhancing/)
})

test('successful enhancement displays feedback and lets the user restore the original', () => {
  const markup = renderControl({
    canRestore: true,
    feedback: 'Prompt enhanced. Review or edit it before generating.',
  })

  assert.match(markup, /role="status"/)
  assert.match(markup, /Prompt enhanced/)
  assert.match(markup, /Restore original/)
})

test('enhancement failures display an accessible error', () => {
  const markup = renderControl({ error: 'Prompt enhancement took too long.' })

  assert.match(markup, /role="alert"/)
  assert.match(markup, /Prompt enhancement took too long/)
})
