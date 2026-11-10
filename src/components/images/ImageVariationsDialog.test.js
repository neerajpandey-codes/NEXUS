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
const { default: ImageVariationsDialog } = await vite.ssrLoadModule('/src/components/images/ImageVariationsDialog.jsx')
after(async () => vite.close())

const sourceImage = {
  image_id: '81c1a84a-93a8-4e03-a709-d97746b0ab29',
  image_url: 'http://127.0.0.1:8000/api/images/history/81c1a84a-93a8-4e03-a709-d97746b0ab29/content',
  prompt: 'A fox in a forest',
}
const variations = [1, 2, 3].map((number) => ({
  variation_id: `81c1a84a-93a8-4e03-a709-d97746b0ab2${number}`,
  title: `Direction ${number}`,
  prompt: `A fox in a forest, visual direction ${number}, detailed light.`,
}))

const renderDialog = (overrides = {}) => renderToStaticMarkup(createElement(ImageVariationsDialog, {
  sourceImage,
  status: 'ready',
  variations,
  error: '',
  onRetry: () => {},
  onClose: () => {},
  onGenerated: () => {},
  ...overrides,
}))

test('variation dialog shows the selected source and explicitly describes prompt-only behavior', () => {
  const markup = renderDialog()
  assert.match(markup, /Create Variations/)
  assert.match(markup, /A fox in a forest/)
  assert.match(markup, /saved image is not sent to Gemini or the image generator/i)
  assert.match(markup, /Loading saved image/)
  assert.doesNotMatch(markup, /http:\/\/127\.0\.0\.1:8000\/api\/images\/history/)
})

test('variation dialog shows loading and retryable error states', () => {
  assert.match(renderDialog({ status: 'loading', variations: [] }), /Creating three prompt directions/)
  const errorMarkup = renderDialog({ status: 'error', variations: [], error: 'Prompt service unavailable.' })
  assert.match(errorMarkup, /role="alert"/)
  assert.match(errorMarkup, /Try again/)
})

test('variation dialog renders three selectable options and an editable selected prompt', () => {
  const markup = renderDialog()
  assert.match(markup, /role="dialog" aria-modal="true"/)
  assert.match(markup, /tabindex="-1"/)
  assert.match(markup, /Direction 1/)
  assert.match(markup, /Direction 2/)
  assert.match(markup, /Direction 3/)
  assert.match(markup, /aria-pressed="true"/)
  assert.match(markup, /id="selected-variation-prompt"/)
  assert.match(markup, /Generate This Variation/)
  assert.match(markup, /Negative prompt \(optional\)/)
  assert.match(markup, /aria-expanded="false" aria-controls="variation-negative-prompt-panel"/)
})
