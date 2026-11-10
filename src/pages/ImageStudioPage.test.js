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
const { default: ImageStudioPage } = await vite.ssrLoadModule('/src/pages/ImageStudioPage.jsx')

after(async () => vite.close())

const renderPage = (studioState) => renderToStaticMarkup(createElement(ImageStudioPage, {
  studioState,
  onStudioStateChange: () => {},
}))

test('image generation loading state displays progress and disables generate', () => {
  const markup = renderPage({ status: 'generating', result: null, error: '' })

  assert.match(markup, /Generating image\.\.\./)
  assert.match(markup, /NEXUS is creating your image/)
  assert.match(markup, /<button[^>]*disabled=""[^>]*>[\s\S]*Generating image/)
})

test('negative prompt control is optional and collapsed by default', () => {
  const markup = renderPage({ status: 'idle', result: null, error: '' })

  assert.match(markup, /Negative prompt \(optional\)/)
  assert.match(markup, /aria-expanded="false" aria-controls="negative-image-prompt-panel"/)
  assert.doesNotMatch(markup, /id="negative-image-prompt"/)
})

test('generated image renders with its prompt and a downloadable PNG link', () => {
  const dataUrl = 'data:image/png;base64,iVBORw0KGgo='
  const markup = renderPage({
    status: 'ready',
    error: '',
    result: {
      image_data_url: dataUrl,
      prompt: 'A futuristic city at night',
      width: 1024,
      height: 1024,
    },
  })

  assert.match(markup, new RegExp(`<img[^>]*src="${dataUrl.replace(/[+/=]/g, '\\$&')}"`))
  assert.match(markup, /alt="Generated image: A futuristic city at night"/)
  assert.match(markup, new RegExp(`<a[^>]*href="${dataUrl.replace(/[+/=]/g, '\\$&')}"[^>]*download="nexus-generated-image.png"`))
  assert.match(markup, /Download PNG/)
})

test('image generation errors render as an accessible alert', () => {
  const markup = renderPage({ status: 'error', result: null, error: 'Rate limit reached. Try again shortly.' })

  assert.match(markup, /role="alert"/)
  assert.match(markup, /Rate limit reached\. Try again shortly\./)
})
