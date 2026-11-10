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
const { default: ImageHistoryGallery } = await vite.ssrLoadModule('/src/components/images/ImageHistoryGallery.jsx')
after(async () => vite.close())

const image = {
  image_id: '81c1a84a-93a8-4e03-a709-d97746b0ab29',
  prompt: 'A quiet glass observatory beneath the stars',
  image_url: 'http://127.0.0.1:8000/api/images/history/81c1a84a-93a8-4e03-a709-d97746b0ab29/content',
  created_at: '2026-11-07T10:00:00Z',
  width: 1024,
  height: 1024,
  status: 'ready',
}

const renderGallery = (overrides = {}) => renderToStaticMarkup(createElement(ImageHistoryGallery, {
  history: [],
  historyTotal: 0,
  status: 'ready',
  error: '',
  selectedItem: null,
  deletingImageId: null,
  loadingMore: false,
  onSelect: () => {},
  onClosePreview: () => {},
  onDelete: () => {},
  onRefresh: () => {},
  onLoadMore: () => {},
  onCreateVariations: () => {},
  ...overrides,
}))

test('history gallery shows a loading state and a helpful empty state', () => {
  assert.match(renderGallery({ status: 'loading' }), /Loading saved images/)
  assert.match(renderGallery(), /No saved images yet/)
})

test('history gallery shows image, prompt, date and accessible delete control', () => {
  const markup = renderGallery({ history: [image], historyTotal: 1 })

  assert.match(markup, /A quiet glass observatory beneath the stars/)
  assert.match(markup, /2026-11-07T10:00:00Z/)
  assert.match(markup, /Delete image: A quiet glass observatory beneath the stars/)
  assert.match(markup, /Create variations from: A quiet glass observatory beneath the stars/)
  assert.match(markup, /Create Variations/)
  assert.doesNotMatch(markup, /Load more images/)
  assert.match(markup, /Loading image/)
  assert.doesNotMatch(markup, /http:\/\/127\.0\.0\.1:8000\/api\/images\/history/)
})

test('history preview displays the original prompt and image download', () => {
  const markup = renderGallery({ selectedItem: image })

  assert.match(markup, /role="dialog" aria-modal="true"/)
  assert.match(markup, /tabindex="-1"/)
  assert.match(markup, /Original prompt/)
  assert.match(markup, /A quiet glass observatory beneath the stars/)
  assert.match(markup, /Download PNG/)
  assert.match(markup, /Loading saved image/)
  assert.match(markup, /disabled=""/)
  assert.doesNotMatch(markup, /href="http:\/\/127\.0\.0\.1:8000\/api\/images\/history/)
})

test('history gallery offers pagination when more records exist', () => {
  assert.match(renderGallery({ history: [image], historyTotal: 21 }), /Load more images/)
  assert.match(renderGallery({ history: [image], historyTotal: 21, loadingMore: true }), /Loading\.\.\./)
})
